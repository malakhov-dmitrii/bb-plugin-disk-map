// A single-client metadata provider, with a private pipe for its lifetime.
// Only the existing map and its manifest survive a session. No device access.
#include "rebuild.hpp"
#include "budget.hpp"
#include <iostream>
#include <sys/mount.h>
#include <signal.h>
#include <sys/resource.h>
#include <libproc.h>

namespace dm {
inline double now(){
    return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count();
}
inline bool idValid(const std::string& id){
    if(id.size()==32)return id.find_first_not_of("0123456789abcdef")==std::string::npos;
    if(id.size()!=36)return false;
    for(size_t i=0;i<id.size();++i){
        if(i==8||i==13||i==18||i==23){ if(id[i]!='-')return false; }
        else if(!((id[i]>='0'&&id[i]<='9')||(id[i]>='a'&&id[i]<='f')))return false;
    }
    return true;
}
struct Descriptor {
    int fd;
    explicit Descriptor(int n):fd(n){}
    ~Descriptor(){if(fd>=0)close(fd);}
    Descriptor(const Descriptor&)=delete;
    Descriptor& operator=(const Descriptor&)=delete;
};
struct Draft {
    int folder;
    std::string name;
    Descriptor data;
    bool done=false;
    Draft(int folder,const std::string& id):folder(folder),name(id+".dmap"),
        data(openat(folder,name.c_str(),O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600)){
        demand(data.fd>=0,"destination");
    }
    ~Draft(){
        if(!done){
            struct stat one,two;
            if(!fstat(data.fd,&one) && !fstatat(folder,name.c_str(),&two,AT_SYMLINK_NOFOLLOW)
               &&one.st_dev==two.st_dev &&one.st_ino==two.st_ino)unlinkat(folder,name.c_str(),0);
        }
    }
};
static void identify(const std::string& path,int fd,struct stat& st){
    char name[PATH_MAX]{};
    demand(fd>=0&&!fstat(fd,&st)&&S_ISDIR(st.st_mode)&&!(st.st_flags&SF_DATALESS)
       &&!fcntl(fd,F_GETPATH,name)&&path==name,"root_identity");
    struct statfs fs;
    demand(!fstatfs(fd,&fs)&&bool(fs.f_flags&MNT_LOCAL)&&!strcmp(fs.f_fstypename,"apfs"),"root_volume");
}
static bool rootMatches(const std::string& path,const struct stat& old){
    struct stat st{};
    return !fstatat(AT_FDCWD,path.c_str(),&st,AT_SYMLINK_NOFOLLOW_ANY)
       &&S_ISDIR(st.st_mode)&&!(st.st_flags&SF_DATALESS)&&old.st_dev==st.st_dev&&old.st_ino==st.st_ino
       &&old.st_birthtimespec.tv_sec==st.st_birthtimespec.tv_sec&&old.st_birthtimespec.tv_nsec==st.st_birthtimespec.tv_nsec;
}
class Service {
    const std::string root,omit;
    Descriptor home,storage;
    struct stat rootId{},storageId{};
    Options opts;
    std::unique_ptr<Journal> events;
    Base base;
    Changes accumulated;
    size_t footprint=0;
    bool needCold=true;
    unsigned generation=0,seq=0;
    uint64_t origin=0;
    const uid_t uid=geteuid();
    const gid_t gid=getegid();
    const pid_t caller=getppid();
    const std::string writers;
    const unsigned horizon;
#ifdef DM_TEST_CONTROLS
    bool fakeDrop=false;
#endif
    void check()const{
        demand(geteuid()==uid && getegid()==gid && rootMatches(root,rootId)&&rootMatches(omit,storageId),"identity_changed");
        struct stat secure{};
        demand(!fstat(storage.fd,&secure)&&secure.st_uid==uid&&!(secure.st_mode&0077),"private_output");
        Descriptor d(openDirectory(AT_FDCWD,root.c_str()));
        demand(d.fd>=0,"root_permission");
    }
    void walk(int fd){
        events.reset();
        accumulated.clear();footprint=0;
        events=std::make_unique<Journal>(root,omit,storage.fd);
        recent.begin(horizon);
        origin=time(nullptr);
        base.load(root,omit,fd);
        base.built=now();++generation;needCold=!events->active();
    }
    // Only reuse a recent, same-boot generation. The display index itself
    // remains usable for longer through the existing snapshot/log reader.
    static bool fresh(uint64_t created){
        timeval boot{};
        size_t n=sizeof(boot);
        uint64_t t=time(nullptr);
        return !sysctlbyname("kern.boottime",&boot,&n,nullptr,0)&&n==sizeof(boot)&&
               created>uint64_t(boot.tv_sec)&&created<=t&&t-created<900;
    }
    std::string seed(const std::string& id,const Report& report,uint64_t since)const{
        if(!events->active()||!since||!fresh(origin)||report.recheck.size()>Report::maxHints)return {};
        auto pairs=report.firmlinks;
        if(!report.rounds){
            for(const auto& [path,link]:recent.firmlinks){
                auto at=base.lookup.find(path);
                if(at!=base.lookup.end())pairs.emplace_back(at->second,link);
            }
        }
        // The format tag exceeds the directory limit, so old seeds fail closed.
        std::string fields=std::to_string(origin)+"."+std::to_string(since)+".2000001."+std::to_string(pairs.size());
        for(const auto& [i,link]:pairs){
            fields+="."+std::to_string(i)+"."+std::to_string(link.entry)+"."+std::to_string(link.target)+
                    "."+std::to_string(link.seconds)+"."+std::to_string(link.nanoseconds);
        }
        for(uint32_t block:report.recheck)fields+="."+std::to_string(block);
        if(fields.size()>138900)return {};
        return report.digest.finish(root,id,fields)+"."+fields;
    }
    // A validated old map replays from its *own* pre-scan cursor. Never
    // advance that cursor with the newer deltas in tree's .log file.
    void resume(V request){
        const auto space=request.find(' ');
        demand(space!=V::npos,"invalid_seed");
        std::string id(request.substr(0,space));
        request.remove_prefix(space+1);
        demand(idValid(id)&&request.size()>65&&request[64]=='.',"invalid_seed");
        V expected=request.substr(0,64);
        request.remove_prefix(65);
        V fields=request;
        auto number=[&](){
            demand(!request.empty(),"invalid_seed");
            uint64_t n=0;
            auto [end,err]=std::from_chars(request.data(),request.data()+request.size(),n);
            demand(err==std::errc{},"invalid_seed");
            request.remove_prefix(size_t(end-request.data()));
            if(!request.empty()){
                demand(request.size()>1&&request.front()=='.',"invalid_seed");
                request.remove_prefix(1);
            }
            return n;
        };
        origin=number();
        demand(fresh(origin)&&!request.empty(),"expired_seed");
        uint64_t since=number();
        demand(since>0,"invalid_seed");
        Descriptor file(openat(storage.fd,(id+".dmap").c_str(),O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK));
        demand(file.fd>=0,"missing_base");
        base.map(file.fd);
        Digest digest;
        digest.add(V(base.data,base.bytes));
        demand(digest.finish(root,id,fields)==expected&&base.valid(),"corrupt_seed");
        recent.begin(horizon);
        demand(number()==2000001,"legacy_seed");
        const uint64_t bindings=number();
        demand(bindings<=RecentNames::maxLinks,"invalid_seed");
        for(uint64_t n=0;n<bindings;++n){
            auto slot=number();
            Firmlink ids{number(),number(),number(),number()};
            demand(slot>0&&slot<base.blocks.size()&&ids.target&&ids.entry&&ids.entry!=ids.target&&
                   ids.nanoseconds<1000000000,"invalid_seed");
            auto path=std::string(keyOf(base.blocks[slot]));
            demand(recent.firmlinks.emplace(path,ids).second,"invalid_seed");
        }
        SnapshotEvents extra;
        for(size_t n=0;!request.empty();++n){
            auto i=number();
            demand(n<Report::maxHints&&i<base.blocks.size(),"invalid_seed");
            extra.touched.emplace(std::string(keyOf(base.blocks[i])),kFSEventStreamEventFlagItemIsDir);
        }
        absorb(extra);
        events=std::make_unique<Journal>(root,omit,storage.fd,since);
        demand(events->active(),"history_unavailable");
        base.built=now();++generation;needCold=false;
    }
    void absorb(SnapshotEvents& changes){
        demand(!changes.lost,"lost_events");
        for(const auto &[key,mask]:changes.touched){
            auto [at,added]=accumulated.try_emplace(key,0);
            if(added)footprint+=key.size();
            at->second|=mask;
        }
        demand(footprint<16u*1024*1024 && accumulated.size()<=65536,"reseed_bound");
    }
    void checkFirmlinks()const{
        for(const auto& [path,link]:recent.firmlinks){
            Batch current;
            current.path=path;
            struct stat st{};
            demand(openRequested(opts,current)&&current.fd>=0&&
                   !readMetadata([&]{return fstat(current.fd,&st);})&&st.st_dev==opts.device&&
                   !(st.st_flags&SF_DATALESS)&&link.matches(link.entry,st),"firmlink_changed");
        }
    }
public:
    Service(std::string dir,std::string skip,std::string track,unsigned seconds):root(dir),omit(skip),
        home(openDirectory(AT_FDCWD,dir.c_str())),storage(openDirectory(AT_FDCWD,skip.c_str())),writers(track),horizon(seconds){
        demand(seconds<=86400,"invalid_age");
        demand(track=="off"||track=="caller","invalid_writers");
        demand(uid!=0 && geteuid()==getuid()&&getegid()==getgid(),"credentials");
        demand(!dir.empty() && dir.front()=='/' && !skip.empty() && skip.front()=='/' &&
               !below(dir,skip) && !below(dir,"/Volumes")&&!below(dir,"/System/Volumes")&&
               !below(skip,"/Volumes")&&!below(skip,"/System/Volumes"),"root_scope");
        identify(dir,home.fd,rootId);identify(skip,storage.fd,storageId);
        struct stat local{};
        demand(!stat("/",&local)&&storageId.st_dev==local.st_dev,"different_volume");
        check();
        opts.root=home.fd;opts.path=dir;opts.device=rootId.st_dev;
        opts.exclude=skip;opts.excludeInode=storageId.st_ino;opts.threads=8;
        opts.readAhead=prefetch::startupAPFS(home.fd,opts.device);
    }
    void request(const std::string& args,const std::string& mode){
        double start=now();
        Budget::check();
        auto cut=args.find(' ');
        auto key=args.substr(0,cut);
        demand(idValid(key),"bad_token");
#ifdef DM_TEST_CONTROLS
        if(mode=="gap"){fakeDrop=true;std::cout<<"{\"gap\":true}"<<std::endl;return;}
#endif
        demand(mode=="auto"||mode=="walk"||mode=="only-events","bad_request");
        check();
        Draft draft(storage.fd,key);
        Report report;SnapshotEvents edits;
        WriteHints hints;
        double writerTime=0;
        auto since=FSEventsGetCurrentEventId();
        const char* restoreError=nullptr;
        bool resumed=false;
        if(!generation&&cut!=std::string::npos&&mode=="auto"){
            try{resume(V(args).substr(cut+1));resumed=true;}
            catch(const Retry& error){restoreError=error.why;}
        }
        const char* reason=restoreError?restoreError:mode=="walk"?"requested":!generation?"no_source":
            needCold?"offline":!base.valid()?"changed_base":nullptr;
        double fence=0,work=0;
        if(!reason){
            try{
                edits=events->fence();
#ifdef DM_TEST_CONTROLS
                if(fakeDrop){edits.lost=true;fakeDrop=false;}
#endif
                absorb(edits);fence=now()-start;
                demand(getppid()==caller,"caller_gone");
                checkFirmlinks();
                hints.observe(writers,opts.device,caller);
                writerTime=now()-start-fence;
                if(accumulated.empty() && hints.ids.empty() && !recent.tracked)base.publishAll(draft.data.fd,report);
                else Rebuild(base,opts,accumulated,report,hints).exportTo(draft.data.fd);
            }catch(const Retry& e){
                needCold=true;reason=e.why;
            }
        }
        const bool cold=reason;
        if(cold){
            demand(mode!="only-events",reason);
            demand(lseek(draft.data.fd,0,SEEK_CUR)==0,"discard_partial");
            report={};needCold=true;
            walk(draft.data.fd);
            work=now()-start;
            report.blocks=base.blocks.size();report.bytes=base.bytes;
            report.digest.add(V(base.data,base.bytes));
            for(const auto& [path,names]:recent.folders)
                report.remember(base.lookup.at(path));
        }
        demand(base.valid(),"changed_base");
        check();
        struct stat st;
        double copied=now();
        demand(!fsync(draft.data.fd)&&!fstat(draft.data.fd,&st)&&st.st_nlink==1&&
               size_t(st.st_size)==report.bytes && report.bytes>0 && report.blocks>0,"file_status");
        auto next=seed(key,report,since);
        Budget::check();
        base.releasePages();
        draft.done=true;++seq;
        struct rusage_info_v4 u{};
        int rc=proc_pid_rusage(getpid(),RUSAGE_INFO_V4,(rusage_info_t*)&u);
        struct rusage usage{};
        getrusage(RUSAGE_SELF,&usage);
        std::printf("{\"v\":1,\"source\":\"%s\",\"reason\":\"%s\",\"generation\":%u,\"sequence\":%u,"
            "\"watching\":%s,\"event_count\":%llu,\"event_paths\":%zu,\"paths_since_start\":%zu,"
            "\"folders\":%zu,\"source_bytes\":%zu,\"reread\":%zu,\"peers\":%zu,\"rounds\":%zu,\"linked\":%zu,"
            "\"initial_walk_s\":%.6f,\"fence_s\":%.6f,\"materialize_s\":%.6f,\"sync_s\":%.6f,"
            "\"source_s\":%.6f,\"source_age_s\":%.6f,\"footprint_bytes\":%llu,\"resident_bytes\":%llu,"
            "\"peak_rss_bytes\":%ld,\"writer_mode\":\"%s\",\"writer_hint_s\":%.6f,\"writer_gaps\":%u,\"writer_dirs\":%zu,"
            "\"recent_s\":%.6f,\"recent_files\":%zu,\"recent_dirs\":%zu,\"recent_checked\":%zu,\"recent_changed\":%zu,"
            "\"recent_limited\":%s,\"recent_horizon_s\":%u,\"prepared\":%s,\"stable\":false,"
            "\"restored\":%s,\"seed\":\"%s\"}\n",
             cold?"walk":"events",cold?reason:"delivered",generation,seq,events->active()?"true":"false",
             edits.delivered,edits.touched.size(),accumulated.size(),
             report.blocks,report.bytes,report.reads,report.peers,report.rounds,report.linked,
             work,fence,cold?copied-start-work:copied-start-fence-writerTime,now()-copied,now()-start,now()-base.built,
             rc?0ULL:u.ri_phys_footprint,rc?0ULL:u.ri_resident_size,usage.ru_maxrss,writers.c_str(),writerTime,hints.incomplete,hints.reread,
             recent.elapsed,recent.tracked,recent.folders.size(),recent.checked,recent.extra,recent.full?"true":"false",horizon,cold?"false":"true",
             resumed&&!cold?"true":"false",next.c_str());
        std::fflush(stdout);
    }
};
static void error(const char* reason){
    std::printf("{\"v\":1,\"error\":\"%s\"}\n",reason);
    std::fflush(stdout);
}
} // namespace dm
int main(int argc,char** argv)try{
    if(argc!=5 || !*argv[4] || std::strlen(argv[4])>5 || std::strspn(argv[4],"0123456789")!=std::strlen(argv[4]))return 2;
    umask(0077);
    dm::Budget::start();
    dm::Service provider(argv[1],argv[2],argv[3],std::atoi(argv[4]));
    std::cout<<"{\"v\":1,\"ready\":true}"<<std::endl;
    std::string line;
    while(std::getline(std::cin,line)){
        auto pos=line.find(' ');
        if(pos==std::string::npos||line.size()>140000){dm::error("bad_request");continue;}
        try{provider.request(line.substr(pos+1),line.substr(0,pos));}
        catch(const dm::Retry& e){dm::error(e.why);}
        catch(const Interrupted&){dm::error("interrupted");return 2;}
    }
    return 0;
}catch(const dm::Retry& e){dm::error(e.why);return 1;}
catch(...){dm::error("provider_error");return 1;}

