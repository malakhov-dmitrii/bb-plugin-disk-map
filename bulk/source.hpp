#pragma once
// The only input to the cold source is a directory opened by the caller's
// process. The source holds raw, unsummarized directory records in memory.
#include <string>
#include <deque>
#include <vector>
#include <cstdio>
#include <stdexcept>
#include <utility>
#include <sys/mman.h>
#include <charconv>
#include <CommonCrypto/CommonDigest.h>
#include "journal.hpp"
static std::deque<std::string>* receiver=nullptr;
static int generationFd=-1;
static void providerCapture(std::string&& chunk) {
    if(receiver){ receiver->emplace_back(std::move(chunk)); return; }
    for(size_t pos=0;pos<chunk.size();){
        auto n=write(generationFd,chunk.data()+pos,chunk.size()-pos);
        if(n<0&&errno==EINTR)continue;
        if(n<=0)std::_Exit(1);
        pos+=size_t(n);
    }
}
// Keep access, hard link and directory semantics in the ordinary enumerator.
#define DISK_MAP_BULK
#include "../catalog.cpp"
#undef DISK_MAP_BULK

namespace dm {
using V=std::string_view;
struct Retry { const char* why; };
inline void demand(bool condition,const char* why){
    if(!condition)throw Retry{why};
}
template<class T> static T field(V v,size_t pos) {
    demand(pos<=v.size() && sizeof(T)<=v.size()-pos,"corrupt_block");
    T t;std::memcpy(&t,v.data()+pos,sizeof(T));return t;
}
static V keyOf(V v){
    Header h=field<Header>(v,0);
    demand(h.payload+size_t(4)==v.size() && v.size()<=limit && h.pathLength<=v.size()-sizeof(Header),"invalid_header");
    return v.substr(sizeof(Header),h.pathLength);
}
static std::string up(V p){
    auto n=p.find_last_of('/');
    return n==V::npos?std::string{}:std::string(p.substr(0,n));
}
template<class F> static void rows(V v,F fn){
    for(size_t p=sizeof(Header)+keyOf(v).size();p<v.size();){
        auto c=field<Child>(v,p);p+=sizeof(Child);
        demand(c.kind>=directory && c.kind<=Kind::link && c.length && c.length<=v.size()-p,"invalid_row");
        V name=v.substr(p,c.length);
        demand(name!="."&&name!=".."&&name.find('/')==V::npos&&name.find('\0')==V::npos,"invalid_component");
        fn(c,name);p+=c.length;
    }
}
static void writeAll(int fd,V v){
    while(!v.empty()){
        ssize_t n=write(fd,v.data(),v.size());
        if(n<0&&errno==EINTR)continue;
        demand(n>0,"write_failed");v.remove_prefix(size_t(n));
    }
}
// The manifest stores a checksum, directory ordinals and firmlink identities. It contains
// neither paths nor a second copy of the catalogue. The checksum guards against
// accidental corruption of the base, cursor or hints. It is not authentication.
struct Digest {
    CC_SHA256_CTX state{};
    Digest(){CC_SHA256_Init(&state);}
    void add(V bytes){
        demand(bytes.size()<=UINT32_MAX,"source_too_large");
        CC_SHA256_Update(&state,bytes.data(),static_cast<CC_LONG>(bytes.size()));
    }
    std::string finish(V root,V id,V hints)const{
        Digest value=*this;
        value.add(root);value.add(id);value.add(hints);
        unsigned char bytes[CC_SHA256_DIGEST_LENGTH];
        CC_SHA256_Final(bytes,&value.state);
        std::string s;
        for(auto b:bytes){
            constexpr char hex[]="0123456789abcdef";
            s.push_back(hex[b>>4]);s.push_back(hex[b&15]);
        }
        return s;
    }
};
struct Report{
    size_t blocks=0,bytes=0,reads=0,peers=0,rounds=0,linked=0;
    Digest digest;
    std::vector<uint32_t> recheck;
    std::vector<std::pair<size_t,Firmlink>> firmlinks;
    static constexpr size_t maxHints=16384;
    void remember(size_t ordinal){
        if(recheck.size()<=maxHints)recheck.push_back(static_cast<uint32_t>(ordinal));
    }
    void emit(int fd,V block){
        digest.add(block);
        writeAll(fd,block);
    }
};
struct Base{
    int backing=-1;
    char *data=nullptr;
    struct timespec stamp{};
    std::vector<V> blocks;
    std::unordered_map<V,size_t> lookup;
    size_t bytes=0;
    double built=0;
    Base()=default;
    Base(const Base&)=delete;
    Base& operator=(const Base&)=delete;
    ~Base(){release();}
    void release(){
        lookup.clear();blocks.clear();
        if(data){munmap(data,bytes);data=nullptr;}
        if(backing>=0){close(backing);backing=-1;}
        bytes=0;
    }
    bool valid()const{
        struct stat st{};
        return data&&backing>=0&&!fstat(backing,&st)&&size_t(st.st_size)==bytes&&
               stamp.tv_sec==st.st_mtimespec.tv_sec&&stamp.tv_nsec==st.st_mtimespec.tv_nsec;
    }
    void releasePages()const{
        if(bytes<(8u<<20))return;
        // All scanning threads have joined. Replace exactly our own still-live
        // mapping with the same read-only range. Views keep their addresses,
        // while the dashboard no longer pins resident pages from the walk.
        if(mmap(data,bytes,PROT_READ,MAP_PRIVATE|MAP_FIXED,backing,0)!=data)
            _exit(76);
    }
    void load(const std::string& root,const std::string& omit,int fd){
        release();
        std::string name="walk",exclude="--exclude",t="--threads",n="8",progress="--progress";
        char *args[]={name.data(),const_cast<char*>(root.c_str()),exclude.data(),const_cast<char*>(omit.c_str()),t.data(),n.data(),progress.data(),nullptr};
        generationFd=fd;
        int status=walk_main(7,args);
        generationFd=-1;
        demand(status==0,status==2?"interrupted":"walk_failed");
        map(fd);
    }
    void map(int fd){
        release();
        struct stat st{};
        demand(!fstat(fd,&st)&&S_ISREG(st.st_mode)&&st.st_size>0&&st.st_nlink==1&&
               st.st_uid==geteuid()&&!(st.st_mode&0077),"missing_base");
        bytes=size_t(st.st_size);
        stamp=st.st_mtimespec;
        demand(bytes<=(540ull<<20),"source_too_large");
        backing=dup(fd);
        demand(backing>=0,"open_base");
        auto ptr=mmap(nullptr,bytes,PROT_READ,MAP_PRIVATE,backing,0);
        demand(ptr!=MAP_FAILED,"map_base");
        data=static_cast<char*>(ptr);
        blocks.reserve(bytes/470+1);
        lookup.reserve(bytes/512+1);
            for(V v(data,bytes);!v.empty();){
                size_t len=field<uint32_t>(v,0)+size_t(4);
                demand(len<=v.size(),"truncated");
                auto rec=v.substr(0,len);
                demand(blocks.size()<1500000,"too_many_directories");
                auto [ignored,ok]=lookup.emplace(keyOf(rec),blocks.size());
                demand(ok,"duplicate_directory");
                blocks.push_back(rec);
                v.remove_prefix(len);
            }
        demand(!blocks.empty() && keyOf(blocks.front()).empty(),"missing_root");
    }
    // The fd buffer is immutable until the next explicit cold scan.
    void publishAll(int fd,Report& report) const{
        report.emit(fd,V(data,bytes));
        report.blocks=blocks.size();report.bytes=bytes;
    }
};
struct DirectoryReader{
    Options opt;
    Work work{false,1};
    Scanner walker;
    explicit DirectoryReader(const Options& o):opt(o),walker(opt,work,0){
        opt.batch=true;opt.shallow=true;
    }
    // openRequested checks each path component, mount, symlink and device
    // under the calling credentials. A racing replacement triggers a walk.
    std::string read(const std::string& path,uint64_t expected){
        std::deque<std::string> dst;
        auto req=std::make_shared<Batch>();req->path=path;
        if(path.empty()){
            req->fd=openDirectory(opt.root,".");
            demand(req->fd>=0,"root_unavailable");
        }else{
            errno=0;
            if(!openRequested(opt,*req)){
                int e=errno;
                demand(e==EACCES||e==EPERM,"directory_moved");
                if(req->fd>=0)close(req->fd);
                req->fd=-1;
            }
        }
        if(req->fd>=0){
            struct stat st;
            demand(!readMetadata([&]{return fstat(req->fd,&st);})&&recent.matches(path,expected,st)
                   &&st.st_dev==opt.device,"identity_changed");
        }
        receiver=&dst;
        try{walker.process(std::move(req));}catch(...){receiver=nullptr;throw;}
        receiver=nullptr;
        demand(dst.size()==1 && keyOf(dst.front())==path,"unreadable_directory");
        auto header=field<Header>(dst.front(),0);
        if(header.issues && header.pathLength+sizeof(Header)!=dst.front().size())throw Retry{"partial_directory"};
        return std::move(dst.front());
    }
};
struct Requested{
    // false = refresh this one folder. true = also refresh its descendants.
    std::unordered_map<std::string,bool> folders;
    void add(const std::string& key,bool recurse){
        auto [it,first]=folders.try_emplace(key,recurse);
        if(!first)it->second|=recurse;
    }
    void absorb(const Base& base,const Changes& changes){
        for(const auto &[key,flags]:changes){
            const bool subtree=flags&kFSEventStreamEventFlagMustScanSubDirs;
            const bool asDir=flags&kFSEventStreamEventFlagItemIsDir;
            if(key.empty()){
                demand(!subtree,"root_rescan");
                add("",false);
                continue;
            }
            std::string ancestor=up(key);
            bool unknown=false;
            while(!ancestor.empty() && !base.lookup.count(ancestor)){
                ancestor=up(ancestor);unknown=true;
            }
            // For a new path, a full read of the closest existing parent
            // discovers new children. Unknown spellings are handled below.
            add(ancestor,false);
            if(unknown){
                auto off=ancestor.empty()?0:ancestor.size()+1;
                auto sub=key.substr(0,key.find('/',off));
                added.insert(sub);
            }
            if(subtree||asDir){
                bool deep=subtree||bool(flags&(kFSEventStreamEventFlagItemRenamed|
                     kFSEventStreamEventFlagItemChangeOwner|kFSEventStreamEventFlagItemCreated|
                     kFSEventStreamEventFlagItemRemoved|kFSEventStreamEventFlagItemInodeMetaMod));
                add(key,deep);
            }
        }
    }
    std::unordered_set<std::string> added;
};
}
