#pragma once
#include <CoreServices/CoreServices.h>
#include <dispatch/dispatch.h>
#include <string>
#include <unordered_map>
#include <algorithm>
#include <condition_variable>
#include <mutex>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>

namespace dm {
using Changes=std::unordered_map<std::string,uint32_t>;
inline bool below(const std::string& p,const std::string& root){
    return p==root || (p.size()>root.size() && p.compare(0,root.size(),root)==0 &&
           (root=="/" || p[root.size()]=='/'));
}
inline std::string logical(std::string p) {
    const std::string data="/System/Volumes/Data";
    if(p==data)return "/";
    if(below(p,data))return p.substr(data.size());
    return p;
}
struct SnapshotEvents{
    Changes touched;
    uint64_t delivered=0,last=0;
    bool lost=false;
    size_t pathBytes=0;
};
// A session owns a single stream. An on-disk seed must replay the history
// from before its base was built. The separate UI log can be further ahead.
// All writes are on a serial dispatch queue. The requesting thread is separate.
class Journal {
    std::string root,ignore;
    dispatch_queue_t queue=nullptr;
    FSEventStreamRef stream=nullptr;
    SnapshotEvents pending;
    bool running=false;
    int scratch=-1;
    std::mutex gate;
    std::condition_variable signalled;
    std::string marker;
    bool received=false,historyDone=true;
    static void receive(ConstFSEventStreamRef, void* info,size_t count,void* paths,
                         const FSEventStreamEventFlags flags[],const FSEventStreamEventId ids[]) noexcept {
        auto& self=*static_cast<Journal*>(info);
        auto &p=self.pending;
        constexpr unsigned dropped=kFSEventStreamEventFlagUserDropped|kFSEventStreamEventFlagKernelDropped|
            kFSEventStreamEventFlagEventIdsWrapped|kFSEventStreamEventFlagRootChanged;
        try {
            for(size_t i=0;i<count;i++){
                unsigned f=flags[i];
                if(f&dropped){p.lost=true;continue;}
                if(f&kFSEventStreamEventFlagHistoryDone){
                    std::lock_guard lock(self.gate);
                    self.historyDone=true;
                    self.signalled.notify_one();
                    continue;
                }
                if(p.lost)continue;
                const char* raw=static_cast<char**>(paths)[i];
                if(!raw || raw[0]!='/'){p.lost=true;continue;}
                std::string path=logical(raw);
                while(path.size()>1&&path.back()=='/')path.pop_back();
                if(path.find("/../")!=std::string::npos||path.find("/./")!=std::string::npos||
                    path.ends_with("/..")||path.ends_with("/.")||path.find("//")!=std::string::npos){
                    p.lost=true;continue;
                }
                if(below(path,self.ignore)){
                    std::lock_guard lock(self.gate);
                    if(!self.marker.empty() && path==self.marker && ids[i]!=0){
                        self.received=true;
                        self.signalled.notify_one();
                    }
                    continue;
                }
                if(self.root=="/" && (below(path,"/Volumes")||below(path,"/System/Volumes")||
                    below(path,"/dev")||below(path,"/home")))continue;
                // Root comparisons use the spelling returned by F_GETPATH. A stream
                // reporting a different normalization must not silently discard data.
                if(!below(path,self.root)){p.lost=true;continue;}
                if((f&(kFSEventStreamEventFlagMount|kFSEventStreamEventFlagUnmount)) ||
                   (path==self.root && (f&kFSEventStreamEventFlagMustScanSubDirs))){
                    p.lost=true;continue;
                }
                std::string key=path==self.root?"":path.substr(self.root=="/"?1:self.root.size()+1);
                auto [it,added]=p.touched.try_emplace(key,0);
                if(added)p.pathBytes+=key.size();
                it->second|=f;p.delivered++;p.last=std::max(p.last,static_cast<uint64_t>(ids[i]));
                if(p.touched.size()>65536||p.pathBytes>16u*1024*1024)p.lost=true;
            }
        }catch(...){p.lost=true;}
    }
public:
    Journal(std::string key,std::string skip,int folder,uint64_t since=0):root(logical(key)),ignore(logical(skip)),scratch(folder){
        uint64_t current=FSEventsGetCurrentEventId();
        if(!current||since>current)return;
        historyDone=!since;
        auto path=CFStringCreateWithFileSystemRepresentation(nullptr,key.c_str());
        if(!path)return;
        auto workspace=CFStringCreateWithFileSystemRepresentation(nullptr,skip.c_str());
        if(!workspace){CFRelease(path);return;}
        const void* sources[]={path,workspace};
        auto roots=CFArrayCreate(nullptr,sources,below(ignore,root)?1:2,&kCFTypeArrayCallBacks);
        CFRelease(workspace);
        CFRelease(path);
        if(!roots)return;
        FSEventStreamContext context={0,this,nullptr,nullptr,nullptr};
        constexpr unsigned f=kFSEventStreamCreateFlagFileEvents|kFSEventStreamCreateFlagWatchRoot|
                             kFSEventStreamCreateFlagNoDefer;
        stream=FSEventStreamCreate(nullptr,receive,&context,roots,since?since:kFSEventStreamEventIdSinceNow,0.05,f);
        CFRelease(roots);
        if(!stream)return;
        queue=dispatch_queue_create("diskbulk.events",DISPATCH_QUEUE_SERIAL);
        FSEventStreamSetDispatchQueue(stream,queue);
        running=FSEventStreamStart(stream);
    }
    Journal(const Journal&)=delete;
    Journal& operator=(const Journal&)=delete;
    bool active()const{return running;}
    SnapshotEvents fence(){
        SnapshotEvents result;
        if(!running){result.lost=true;return result;}
        // A plain FlushSync can race a write which hasn't reached fseventsd
        // yet. Wait for a unique marker on the same stream and flush again.
        // This is an observed delivery boundary, not a filesystem snapshot.
        char name[80];
        std::snprintf(name,sizeof(name),".barrier-%08x%08x%08x%08x",arc4random(),arc4random(),arc4random(),arc4random());
        {
            std::lock_guard lock(gate);
            received=false;marker=ignore+"/"+name;
        }
        int fd=openat(scratch,name,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
        struct stat opened{},linked{};
        if(fd<0){result.lost=true;return result;}
        bool ok=!fstat(fd,&opened)&&write(fd,"1",1)==1;
        if(close(fd))ok=false;
        if(ok){
            FSEventStreamFlushSync(stream);
            std::unique_lock lock(gate);
            ok=signalled.wait_for(lock,std::chrono::seconds(2),[&]{return received&&historyDone;});
            marker.clear();
        }
        if(!fstatat(scratch,name,&linked,AT_SYMLINK_NOFOLLOW)&&opened.st_ino==linked.st_ino&&
            opened.st_dev==linked.st_dev&&S_ISREG(linked.st_mode)){
            if(unlinkat(scratch,name,0))ok=false;
        }else ok=false;
        if(!ok){result.lost=true;return result;}
        FSEventStreamFlushSync(stream);
        struct Block {Journal *j;SnapshotEvents* r;} block{this,&result};
        dispatch_sync_f(queue,&block,[](void* data){
            auto& b=*static_cast<Block*>(data);
            std::swap(*b.r,b.j->pending);
        });
        return result;
    }
    ~Journal(){
        if(stream){
            if(running)FSEventStreamStop(stream);
            FSEventStreamInvalidate(stream);
            dispatch_sync_f(queue,nullptr,[](void*){});
            FSEventStreamRelease(stream);
        }
        if(queue)dispatch_release(queue);
    }
};
}
