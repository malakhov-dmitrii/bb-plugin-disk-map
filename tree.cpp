// Private query process for one catalogue generation.
//   <file>      folder blocks written by bin/catalog. Never modified.
//   <file>.idx  derived totals, lookup table and hard links. Rebuilt when absent.
//   <file>.log  folders changed after the catalogue, with the FSEvents position.
// Opening a saved generation reads the index and maps the log, not the catalogue.
#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <iostream>
#include <locale.h>
#include <stdexcept>
#include <string>
#include <string_view>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <unordered_map>
#include <unordered_set>
#include <vector>

using std::string;
using View = std::string_view;
static void check(bool ok) { if(!ok) throw std::runtime_error("invalid disk index"); }
template<class T> static T get(View v, size_t at) {
    check(at <= v.size() && v.size()-at >= sizeof(T));
    T t; memcpy(&t, v.data()+at, sizeof t); return t;
}
struct Mapping {
    char *ptr;
    size_t size;
    explicit Mapping(const char *path,bool catalogue=false) {
        int fd=open(path,O_RDONLY|O_NOFOLLOW);
        struct stat s;
        check(fd>=0 && !fstat(fd,&s) && S_ISREG(s.st_mode) && s.st_size>0);
        size=s.st_size;
        ptr=static_cast<char*>(mmap(nullptr,size,PROT_READ,MAP_PRIVATE,fd,0));
        // A fresh index will read every directory block. Queue bounded
        // sequential reads on the same descriptor. An unavailable hint only
        // affects speed. Skip saved indexes and all incremental batches.
        if(catalogue && ptr!=MAP_FAILED && size>=(4u<<20) && size<=(1u<<30) &&
           lstat((string(path)+".idx").c_str(),&s)<0 && errno==ENOENT){
            constexpr size_t chunk=4u<<20;
            for(size_t at=0;at<size;at+=chunk){
                radvisory span{off_t(at),int(std::min(chunk,size-at))};
                if(fcntl(fd,F_RDADVISE,&span)<0)break;
            }
        }
        close(fd);
        check(ptr!=MAP_FAILED);
    }
    ~Mapping(){munmap(ptr,size);}
    View view() const { return {ptr,size}; }
};
struct Row {
    View name;
    uint8_t kind;
    uint64_t bytes,issues,inode;
    bool linked;
};
// A payload is [path length][issues][own bytes][path][rows]. `at` is the
// position of a row inside its payload.
static View keyOf(View payload){ return payload.substr(16,get<uint32_t>(payload,0)); }
template<class Fn> static void each(View payload,Fn f){
    size_t at=16+get<uint32_t>(payload,0);
    check(at<=payload.size());
    while(at<payload.size()){
        View v=payload.substr(at);
        size_t n=get<uint16_t>(v,0);
        check(n>0 && v.size()>=24+n);
        Row r{v.substr(24,n),get<uint8_t>(v,2),get<uint64_t>(v,4),get<uint8_t>(v,3),
              get<uint64_t>(v,12),get<uint32_t>(v,20)>1};
        check(r.kind>=1 && r.kind<=3 && r.name!="." && r.name!=".." && r.name.find('/')==View::npos);
        f(r,static_cast<uint32_t>(at));
        at+=24+n;
    }
}
static string join(View base,View name) {
    string path(base);
    if(!path.empty())path+='/';
    return path.append(name);
}
static View parent(View s){
    auto at=s.rfind('/');
    return at==View::npos?View{}:s.substr(0,at);
}
// An update block with this bit in its path length holds only the named rows
// of a big folder. A row of kind 0 is a name that no longer exists.
constexpr uint32_t partialBlock=UINT32_C(1)<<31;
template<class Fn> static void blocks(View v,Fn fn,bool updates=false){
    while(!v.empty()){
        size_t n=get<uint32_t>(v,0);
        check(n>=16 && n+4<=v.size());
        View payload=v.substr(4,n);
        const uint32_t length=get<uint32_t>(payload,0);
        check((updates?length&~partialBlock:length)<=n-16);
        fn(payload);
        v.remove_prefix(n+4);
    }
}
static string lower(View s){
    string out(s);
    for(char &c:out)if(c>='A' && c<='Z')c+='a'-'A';
    return out;
}
// The folder with the named rows of an update replaced, added or removed.
static string merge(View old,View part,size_t pathLength){
    struct Named { View row; bool used; };
    std::vector<Named> list;
    std::unordered_map<View,size_t> byName;
    for(size_t at=16+pathLength;at<part.size();){
        View v=part.substr(at);
        size_t n=get<uint16_t>(v,0);
        check(n>0 && v.size()>=24+n && get<uint8_t>(v,2)<=3);
        View name=v.substr(24,n);
        check(name!="." && name!=".." && name.find('/')==View::npos);
        check(byName.emplace(name,list.size()).second);
        list.push_back({v.substr(0,24+n),false});
        at+=24+n;
    }
    // A file with another name in this folder: only a full read updates both rows.
    std::unordered_set<uint64_t> linked;
    for(const Named &next:list)
        if(get<uint8_t>(next.row,2) && get<uint32_t>(next.row,20)>1 && get<uint64_t>(next.row,12))
            linked.insert(get<uint64_t>(next.row,12));
    bool shared=false;
    if(!linked.empty())each(old,[&](const Row &r,uint32_t){ if(linked.count(r.inode) && !byName.count(r.name))shared=true; });
    if(shared)return {};
    string out(old.substr(0,16+get<uint32_t>(old,0)));
    memcpy(out.data()+8,part.data()+8,8);
    each(old,[&](const Row &r,uint32_t at){
        auto it=byName.find(r.name);
        if(it==byName.end()){ out.append(old.substr(at,24+r.name.size())); return; }
        Named &next=list[it->second];
        next.used=true;
        if(get<uint8_t>(next.row,2))out.append(next.row);
    });
    for(const Named &next:list)if(!next.used && get<uint8_t>(next.row,2))out.append(next.row);
    // An event can name a removed entry in another case or Unicode form than
    // the stored row. Empty result: only a full read of the folder is right.
    std::unordered_set<string> folded;
    for(const Named &next:list){
        if(next.used || get<uint8_t>(next.row,2))continue;
        View name=next.row.substr(24);
        if(std::any_of(name.begin(),name.end(),[](unsigned char c){ return c>=0x80; }))return {};
        if(folded.empty())each(old,[&](const Row &r,uint32_t){ folded.insert(lower(r.name)); });
        if(folded.count(lower(name)))return {};
    }
    return out;
}
static void quoted(string &out,View s){
    out+='"';
    for(unsigned char c:s){
        if(c<32){char b[8];snprintf(b,sizeof b,"\\u%04x",c);out+=b;}
        else {if(c=='"' || c=='\\')out+='\\';out+=static_cast<char>(c);}
    }
    out+='"';
}
static string decode(View s){
    check(s.size()%2==0);
    string out;
    for(size_t i=0;i<s.size();i+=2){
        unsigned v=0;
        for(auto c:s.substr(i,2)){
            check((c>='0'&&c<='9')||(c>='a'&&c<='f'));
            v=v*16+(c>='a'?c-'a'+10:c-'0');
        }
        out+=char(v);
    }
    return out;
}
// FNV-1a continues over pieces, so a child is found without joining its path.
constexpr uint64_t seed=1469598103934665603ULL;
static uint64_t hashed(uint64_t h,View s){
    for(unsigned char c:s){h^=c;h*=1099511628211ULL;}
    return h;
}
static uint64_t mix(uint64_t h){ h^=h>>32; h*=0x9e3779b97f4a7c15ULL; return h^(h>>29); }
static bool writeAll(int fd,const void *data,size_t size){
    for(auto p=static_cast<const char*>(data);size;){
        ssize_t n=write(fd,p,size);
        if(n<0 && errno==EINTR)continue;
        if(n<=0)return false;
        p+=n; size-=static_cast<size_t>(n);
    }
    return true;
}

constexpr uint32_t none=UINT32_MAX;
// heap: the payload is a changed folder outside the catalogue. mapped: it is
// in the mapped log and is not freed.
enum : uint32_t { live=1, dirty=2, heap=4, mapped=8 };
// Also the record of the index file. Totals cover the whole subtree.
struct Dir {
    uint64_t at;     // payload: catalogue offset, or a memory block when `heap`
    uint64_t bytes;
    uint32_t issues,count,size,flags;
};
struct Place {
    uint32_t dir,at;
    bool operator==(const Place &o) const { return dir==o.dir && at==o.at; }
};
struct Link { uint64_t inode; Place place; };
struct Meta {
    char magic[8];
    uint64_t catalogue,dirs,slots,links,newest[2],reserved;
};
static_assert(sizeof(Dir)==32 && sizeof(Link)==16 && sizeof(Meta)==64);
constexpr char indexMagic[8]={'D','M','I','D','X',0,0,1};
constexpr char logMagic[8]={'D','M','L','O','G',0,0,1};

class Index {
    const Mapping &base;
    string file;
    std::vector<Dir> dirs;
    std::vector<uint64_t> table; // tag in the high half, id + 1 in the low half
    // inode -> every row of a file with several names. The owner comes first:
    // the smallest (folder path, name). Only the owner counts the bytes.
    std::unordered_map<uint64_t,std::vector<Place>> hard;
    std::vector<uint64_t> filter=std::vector<uint64_t>(1<<14); // quick "not a hard link"
    // Inode numbers only grow. A file newer than every known row has no name
    // in a folder that was read earlier. In an APFS volume group the sealed
    // system volume numbers its files in a separate range, marked by bit 59.
    uint64_t newest[2]={0,0},seen[2]={0,0};
    static int range(uint64_t inode){ return inode>>59&1; }
    std::unordered_set<uint64_t> fresh; // inodes that became multiply linked in this change
    std::vector<uint32_t> recent; // folders stored since the last adopt()
    std::unordered_set<uint64_t> adopted; // found by a full search, not yet in the log
    std::vector<uint64_t> loose; // inodes that lost a row: see settle()
    std::unordered_set<uint32_t> unsaved;
    int log=-1;
    uint64_t logBytes=0;
    string position;

    View rows(const Dir &d) const {
        return d.flags&heap ? View(reinterpret_cast<const char*>(d.at),d.size) : base.view().substr(d.at,d.size);
    }
    View key(uint32_t id) const { return keyOf(rows(dirs[id])); }
    bool probable(uint64_t inode) const { uint64_t h=mix(inode); return filter[(h>>6)&(filter.size()-1)]>>(h&63)&1; }
    void remember(uint64_t inode){ uint64_t h=mix(inode); filter[(h>>6)&(filter.size()-1)]|=1ULL<<(h&63); }

    // The hash state after "parent/": one folder serves all its children.
    static uint64_t under(View up){
        uint64_t h=hashed(seed,up);
        return up.empty()?h:hashed(h,"/");
    }
    // The slot of parent/name, dead folders included. `free` gets the first empty slot.
    uint32_t slot(uint64_t h,View up,View name,size_t *free=nullptr) const {
        if(table.empty())return none;
        const size_t mask=table.size()-1,length=up.size()+!up.empty()+name.size();
        for(size_t i=h&mask;;i=(i+1)&mask){
            uint64_t cell=table[i];
            if(!cell){ if(free)*free=i; return none; }
            if(cell>>32!=h>>32)continue;
            View k=key(static_cast<uint32_t>(cell)-1);
            if(k.size()==length && k.substr(length-name.size())==name && k.substr(0,up.size())==up &&
               (up.empty()||k[up.size()]=='/'))return static_cast<uint32_t>(cell)-1;
        }
    }
    uint32_t find(uint64_t start,View up,View name) const {
        uint32_t id=slot(mix(hashed(start,name)),up,name);
        return id!=none && dirs[id].flags&live ? id : none;
    }
    uint32_t find(View path) const { return find(seed,{},path); }
    void enter(uint32_t id){
        if((dirs.size()+1)*10>table.size()*7){
            table.assign(std::max<size_t>(1024,table.size()*2),0);
            for(uint32_t i=0;i<dirs.size();i++)if(i!=id)enter(i);
        }
        size_t free=0;
        View k=key(id);
        // Reuse the lookup hash for the tag, even for long directory paths.
        const uint64_t h=mix(hashed(seed,k));
        check(slot(h,{},k,&free)==none);
        table[free]=h>>32<<32|(id+1);
    }

    bool before(Place a,Place b) const {
        View ka=key(a.dir),kb=key(b.dir);
        if(ka!=kb)return ka<kb;
        auto name=[&](Place p){ View v=rows(dirs[p.dir]).substr(p.at); return v.substr(24,get<uint16_t>(v,0)); };
        return name(a)<name(b);
    }
    bool linkedAt(Place p) const { return get<uint32_t>(rows(dirs[p.dir]),p.at+20)>1; }
    void lead(std::vector<Place> &places){
        size_t best=0;
        for(size_t i=1;i<places.size();i++)if(before(places[i],places[best]))best=i;
        std::swap(places[0],places[best]);
    }
    // Register the rows of a folder that are names of multiply linked files.
    void attach(uint32_t id){
        each(rows(dirs[id]),[&](const Row &r,uint32_t at){
            if(r.kind==1||!r.inode)return;
            seen[range(r.inode)]=std::max(seen[range(r.inode)],r.inode);
            auto it=probable(r.inode)?hard.find(r.inode):hard.end();
            if(it==hard.end()){
                if(!r.linked)return;
                it=hard.emplace(r.inode,std::vector<Place>{}).first;
                remember(r.inode);
                // Another name can be in a folder that was read before the link.
                fresh.insert(r.inode);
            }
            auto &places=it->second;
            Place place{id,at};
            if(std::find(places.begin(),places.end(),place)!=places.end())return;
            places.push_back(place);
            if(places.size()>1 && before(place,places[0])){
                std::swap(places[0],places.back());
                invalidate(key(places.back().dir));
            }
        });
    }
    void detach(uint32_t id){
        each(rows(dirs[id]),[&](const Row &r,uint32_t at){
            if(r.kind==1||!r.inode||!probable(r.inode))return;
            auto it=hard.find(r.inode);
            if(it==hard.end())return;
            auto &places=it->second;
            auto pos=std::find(places.begin(),places.end(),Place{id,at});
            if(pos==places.end())return;
            const bool owner=pos==places.begin();
            *pos=places.back();
            places.pop_back();
            loose.push_back(r.inode);
            if(owner && !places.empty()){
                lead(places);
                invalidate(key(places[0].dir));
            }
        });
    }
    // Without a row that still reports several links the rest are ordinary
    // files. Decide after a replaced folder is attached again, so its links
    // are not forgotten and searched for on every update.
    void settle(){
        for(uint64_t inode:loose){
            auto it=hard.find(inode);
            if(it==hard.end())continue;
            auto &places=it->second;
            if(std::any_of(places.begin(),places.end(),[&](Place p){return linkedAt(p);}))continue;
            for(Place p:places)invalidate(key(p.dir));
            hard.erase(it);
        }
        loose.clear();
    }
    // Count a row that says one link as a name of its multiply linked file.
    void claim(uint64_t inode,Place place){
        auto &places=hard[inode];
        if(std::find(places.begin(),places.end(),place)!=places.end())return;
        places.push_back(place);
        if(before(place,places[0])){
            std::swap(places[0],places.back());
            invalidate(key(places.back().dir));
        }
        invalidate(key(place.dir));
    }
    // Find the other names of newly linked files. Their rows still say one
    // link. A file newer than every earlier row has names only in the folders
    // of this change. An older file needs a search of the whole catalogue.
    void adopt(){
        std::unordered_set<uint64_t> old,young;
        for(uint64_t inode:fresh)if(hard.count(inode))(inode<=newest[range(inode)]?old:young).insert(inode);
        fresh.clear();
        for(int i=0;i<2;i++)newest[i]=std::max(newest[i],seen[i]);
        auto search=[&](uint32_t id,const std::unordered_set<uint64_t> &wanted){
            if(!(dirs[id].flags&live))return;
            each(rows(dirs[id]),[&](const Row &r,uint32_t at){
                if(!r.linked && r.kind!=1 && probable(r.inode) && wanted.count(r.inode))claim(r.inode,{id,at});
            });
        };
        if(!young.empty())for(uint32_t id:recent)search(id,young);
        recent.clear();
        if(old.empty())return;
        for(uint32_t id=0;id<dirs.size();id++)search(id,old);
        adopted.insert(old.begin(),old.end());
    }
    uint64_t allocation(uint32_t id,uint32_t at,const Row &r) const {
        if(!r.inode||!probable(r.inode))return r.bytes;
        auto it=hard.find(r.inode);
        if(it==hard.end())return r.bytes;
        return !it->second.empty() && it->second[0]==Place{id,at}?r.bytes:0;
    }

    Dir &total(uint32_t id,unsigned depth=0){
        check(depth<=1024);
        if(!(dirs[id].flags&dirty))return dirs[id];
        View payload=rows(dirs[id]),path=keyOf(payload);
        uint64_t bytes=get<uint64_t>(payload,8),issues=get<uint32_t>(payload,4),count=1;
        const uint64_t start=under(path);
        each(payload,[&](Row r,uint32_t at){
            if(r.kind==1 && !r.issues){
                uint32_t child=find(start,path,r.name);
                if(child!=none){
                    const Dir &sub=total(child,depth+1);
                    count+=sub.count; bytes+=sub.bytes; issues+=sub.issues;
                    return;
                }
                r.issues++;
            }
            count++; issues+=r.issues;
            bytes+=allocation(id,at,r);
        });
        check(issues<=UINT32_MAX && count<=UINT32_MAX);
        Dir &d=dirs[id];
        d.bytes=bytes; d.issues=static_cast<uint32_t>(issues); d.count=static_cast<uint32_t>(count);
        d.flags&=~dirty;
        return d;
    }
    // The folder and every ancestor, present or not.
    void invalidate(View path){
        for(;;){
            uint32_t id=find(path);
            if(id!=none)dirs[id].flags|=dirty;
            if(path.empty())break;
            path=parent(path);
        }
    }
    void release(Dir &d){
        if((d.flags&(heap|mapped))==heap)free(reinterpret_cast<void*>(d.at));
        d.flags&=~(heap|mapped);
    }
    // Create or replace a folder. The payload carries its full path. A
    // borrowed payload must stay readable for the life of the process.
    uint32_t store(View payload,bool borrow=false){
        check(payload.size()<=UINT32_MAX);
        char *copy=const_cast<char*>(payload.data());
        if(!borrow){
            copy=static_cast<char*>(malloc(payload.size()));
            check(copy);
            memcpy(copy,payload.data(),payload.size());
        }
        const Dir next{reinterpret_cast<uint64_t>(copy),0,0,0,static_cast<uint32_t>(payload.size()),
                       live|dirty|heap|(borrow?mapped:0)};
        View path=keyOf(payload);
        uint32_t id=slot(mix(hashed(seed,path)),{},path);
        if(id==none){
            check(dirs.size()<none-1);
            id=static_cast<uint32_t>(dirs.size());
            dirs.push_back(next);
            enter(id);
        }else{
            release(dirs[id]);
            dirs[id]=next;
        }
        unsaved.insert(id);
        return id;
    }
    // A new subtree is dirty as a whole: its caller marks the ancestors once.
    void put(View payload,bool ancestors=true,bool borrow=false){
        uint32_t id=find(keyOf(payload));
        if(id!=none)detach(id);
        id=store(payload,borrow);
        recent.push_back(id);
        attach(id);
        settle();
        if(ancestors)invalidate(key(id));
    }
    // A removed folder keeps its path, so the lookup table stays valid.
    void kill(uint32_t id){
        detach(id);
        settle();
        string path(key(id));
        if(dirs[id].flags&heap){
            string stub(16,'\0');
            uint32_t n=static_cast<uint32_t>(path.size());
            memcpy(stub.data(),&n,4);
            stub+=path;
            store(stub);
        }
        dirs[id].flags&=~(live|dirty);
        unsaved.insert(id);
    }
    void drop(View path) {
        uint32_t id=find(path);
        if(id==none)return;
        std::vector<string> children;
        each(rows(dirs[id]),[&](const Row &r,uint32_t){ if(r.kind==1)children.push_back(join(path,r.name)); });
        kill(id);
        for(auto &child:children)drop(child);
    }
    static string rekey(View path,View payload){
        string out(payload.substr(0,16));
        uint32_t n=static_cast<uint32_t>(path.size());
        memcpy(out.data(),&n,4);
        out+=path;
        return out.append(payload.substr(16+get<uint32_t>(payload,0)));
    }

    size_t show(uint32_t id,unsigned level,size_t offset,const string &query,string &out){
        struct Item { View name; uint8_t kind; uint64_t bytes,issues; uint32_t child; };
        View payload=rows(dirs[id]),path=keyOf(payload);
        std::vector<Item> list;
        const uint64_t start=under(path);
        each(payload,[&](Row r,uint32_t at){
            if(level && !r.bytes && r.kind!=1)return;
            if(!query.empty() && !strcasestr(string(r.name).c_str(),query.c_str()))return;
            uint32_t child=none;
            if(r.kind==1 && !r.issues){
                child=find(start,path,r.name);
                if(child==none)r.issues++;
                else { r.bytes=dirs[child].bytes; r.issues=dirs[child].issues; }
            }else r.bytes=allocation(id,at,r);
            if(!level || r.bytes)list.push_back({r.name,r.kind,r.bytes,r.issues,child});
        });
        size_t end=std::min(list.size(),offset+(level==0?200:level==1?24:10));
        std::partial_sort(list.begin(),list.begin()+end,list.end(),[](const Item &a,const Item &b){
            return a.bytes==b.bytes?a.name<b.name:a.bytes>b.bytes;
        });
        out+='[';
        for(size_t i=offset;i<end;i++){
            const auto &r=list[i];
            if(i!=offset)out+=',';
            out+='[';quoted(out,r.name);
            out+=','+std::to_string(int(r.kind))+','+std::to_string(r.bytes)+','+std::to_string(r.issues);
            if(level<2 && r.kind==1 && r.bytes && r.child!=none && (level || i<16) && query.empty()){
                out+=',';
                show(r.child,level+1,0,"",out);
            }
            out+=']';
        }
        out+=']';
        return list.size();
    }

    // ---- index file ----
    bool load(){
        int fd=open((file+".idx").c_str(),O_RDONLY|O_NOFOLLOW);
        if(fd<0)return false;
        Meta meta;
        struct stat st;
        bool ok=!fstat(fd,&st) && read(fd,&meta,sizeof meta)==sizeof meta && !memcmp(meta.magic,indexMagic,8) &&
                meta.catalogue==base.size && meta.dirs && meta.dirs<none && meta.slots>=meta.dirs &&
                !(meta.slots&(meta.slots-1)) && meta.links<=UINT32_MAX &&
                static_cast<uint64_t>(st.st_size)==sizeof meta+meta.dirs*sizeof(Dir)+meta.slots*8+meta.links*sizeof(Link);
        std::vector<Link> links;
        auto fill=[&](void *to,size_t size){
            for(auto p=static_cast<char*>(to);ok && size;){
                ssize_t n=read(fd,p,size);
                if(n<=0){ ok=false; break; }
                p+=n; size-=static_cast<size_t>(n);
            }
        };
        if(ok){
            dirs.resize(meta.dirs); table.resize(meta.slots); links.resize(meta.links);
            fill(dirs.data(),meta.dirs*sizeof(Dir));
            fill(table.data(),meta.slots*8);
            fill(links.data(),meta.links*sizeof(Link));
        }
        close(fd);
        // Never follow a damaged record outside the catalogue.
        for(size_t i=0;ok && i<dirs.size();i++){
            const Dir &d=dirs[i];
            ok=(d.flags&~dirty)==live && d.size>=16 && d.at<=base.size && base.size-d.at>=d.size;
        }
        for(size_t i=0;ok && i<table.size();i++)ok=static_cast<uint32_t>(table[i])<=dirs.size();
        for(const Link &l:links){
            if(!ok)break;
            ok=l.place.dir<dirs.size() && l.place.at>=16 && l.place.at<=dirs[l.place.dir].size-24u;
            if(ok){ hard[l.inode].push_back(l.place); remember(l.inode); }
        }
        if(!ok){ dirs.clear(); table.clear(); hard.clear(); std::fill(filter.begin(),filter.end(),0); return false; }
        for(int i=0;i<2;i++)newest[i]=seen[i]=meta.newest[i];
        return true;
    }
    void build(){
        blocks(base.view(),[&](View payload){
            check(payload.size()<=UINT32_MAX && dirs.size()<none-1);
            dirs.push_back({static_cast<uint64_t>(payload.data()-base.ptr),0,0,0,static_cast<uint32_t>(payload.size()),live|dirty});
        });
        check(!dirs.empty());
        size_t slots=1024;
        while(slots<dirs.size()*2)slots*=2;
        table.assign(slots,0);
        for(uint32_t id=0;id<dirs.size();id++)enter(id);
        check(find("")!=none);
        for(uint32_t id=0;id<dirs.size();id++)attach(id);
        // Every inode is older than the catalogue: look for names read before a link appeared.
        for(int i=0;i<2;i++)newest[i]=seen[i];
        adopt();
        // The index file keeps these names.
        adopted.clear();
        for(auto &[inode,places]:hard)lead(places);
        total(find(""));
        save();
    }
    void save() const {
        string target=file+".idx",tmp=target+".tmp";
        int fd=open(tmp.c_str(),O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW,0600);
        if(fd<0)return;
        std::vector<Link> links;
        for(auto &[inode,places]:hard)for(Place p:places)links.push_back({inode,p});
        Meta meta{{},base.size,dirs.size(),table.size(),links.size(),{newest[0],newest[1]},0};
        memcpy(meta.magic,indexMagic,8);
        bool ok=writeAll(fd,&meta,sizeof meta) && writeAll(fd,dirs.data(),dirs.size()*sizeof(Dir)) &&
                writeAll(fd,table.data(),table.size()*8) && writeAll(fd,links.data(),links.size()*sizeof(Link));
        ok=!close(fd) && ok;
        // A failed write only costs the next start a rebuild.
        if(!ok || rename(tmp.c_str(),target.c_str()))unlink(tmp.c_str());
    }

    // ---- change log ----
    // Frame: [kind][length][body][checksum]. P = folder payload, D = removed
    // path, A = rows that say one link but are names of a multiply linked
    // file, C = FSEvents position reached by everything before it.
    static void frame(string &out,char kind,View body){
        uint32_t head[2]={static_cast<uint32_t>(kind),static_cast<uint32_t>(body.size())};
        size_t start=out.size();
        out.append(reinterpret_cast<const char*>(head),8).append(body);
        uint64_t sum=mix(hashed(seed,View(out).substr(start)));
        out.append(reinterpret_cast<const char*>(&sum),8);
    }
    string header() const {
        string out(logMagic,8);
        uint64_t size=base.size;
        return out.append(reinterpret_cast<const char*>(&size),8);
    }
    // [inode] then [path length][path][name length][name] for each such row.
    // A frame without rows still records that the search was done.
    void names(string &out,uint64_t inode) const {
        auto it=hard.find(inode);
        if(it==hard.end())return;
        string body(reinterpret_cast<const char*>(&inode),8);
        for(Place p:it->second){
            if(linkedAt(p))continue;
            View path=key(p.dir),row=rows(dirs[p.dir]).substr(p.at);
            const uint32_t n=static_cast<uint32_t>(path.size());
            const uint16_t m=get<uint16_t>(row,0);
            body.append(reinterpret_cast<const char*>(&n),4).append(path);
            body.append(reinterpret_cast<const char*>(&m),2).append(row.substr(24,m));
        }
        frame(out,'A',body);
    }
    void named(View body){
        const uint64_t inode=get<uint64_t>(body,0);
        const bool known=hard.count(inode);
        for(size_t at=8;at<body.size();){
            const uint32_t n=get<uint32_t>(body,at);
            check(body.size()-at-4>=n);
            View path=body.substr(at+4,n);
            at+=4+n;
            const uint16_t m=get<uint16_t>(body,at);
            check(body.size()-at-2>=m);
            View name=body.substr(at+2,m);
            at+=2+m;
            uint32_t id=known?find(path):none;
            if(id==none)continue;
            each(rows(dirs[id]),[&](const Row &r,uint32_t row){
                if(r.kind!=1 && r.inode==inode && r.name==name)claim(inode,{id,row});
            });
        }
        // The search that found these names is already done.
        fresh.erase(inode);
    }
    void replay(){
        string path=file+".log";
        log=open(path.c_str(),O_RDWR|O_CREAT|O_NOFOLLOW,0600);
        if(log<0)return;
        struct stat st;
        check(!fstat(log,&st));
        // Changed folders stay in the mapped log. Later writes only append.
        size_t have=static_cast<size_t>(st.st_size);
        void *data=have?mmap(nullptr,have,PROT_READ,MAP_PRIVATE,log,0):MAP_FAILED;
        if(data==MAP_FAILED)have=0;
        View v(have?static_cast<const char*>(data):"",have);
        size_t valid=0;
        if(v.substr(0,16)==header()){
            valid=16;
            while(v.size()-valid>=16){
                View rest=v.substr(valid);
                uint32_t kind=get<uint32_t>(rest,0),length=get<uint32_t>(rest,4);
                if(rest.size()-16<length || get<uint64_t>(rest,8+length)!=mix(hashed(seed,rest.substr(0,8+length))))break;
                View body=rest.substr(8,length);
                try{
                    if(kind=='P'){
                        check(body.size()>=16 && get<uint32_t>(body,0)<=body.size()-16);
                        each(body,[](const Row &,uint32_t){});
                        put(body,true,true);
                    }else if(kind=='D'){
                        uint32_t id=find(body);
                        if(id!=none){ kill(id); invalidate(body); }
                    }else if(kind=='A')named(body);
                    else if(kind=='C')position=string(body);
                    else break;
                }catch(...){ break; }
                valid+=16+length;
            }
        }
        // Drop a torn tail, or a log of another catalogue, before appending.
        if(valid<16){
            string head=header();
            if(ftruncate(log,0) || pwrite(log,head.data(),head.size(),0)!=16){ close(log); log=-1; return; }
            valid=16;
        }else if(valid<have && ftruncate(log,static_cast<off_t>(valid))){ close(log); log=-1; return; }
        logBytes=valid;
        unsaved.clear();
        adopt();
        total(find(""));
    }
    bool append(const string &data){
        if(log<0)return false;
        for(size_t done=0;done<data.size();){
            ssize_t n=pwrite(log,data.data()+done,data.size()-done,static_cast<off_t>(logBytes+done));
            if(n<0 && errno==EINTR)continue;
            if(n<=0){
                // Keep the file a valid prefix. The position stays behind.
                if(ftruncate(log,static_cast<off_t>(logBytes))){ close(log); log=-1; }
                return false;
            }
            done+=static_cast<size_t>(n);
        }
        logBytes+=data.size();
        return true;
    }
    void changed(string &out,uint32_t id) const {
        if(dirs[id].flags&live)frame(out,'P',rows(dirs[id]));
        else frame(out,'D',key(id));
    }
public:
    uint64_t opened[3];
    Index(const Mapping &catalogue,const char *path):base(catalogue),file(path){
        if(!load())build();
        const Dir &root=dirs[find("")];
        opened[0]=root.bytes; opened[1]=root.issues; opened[2]=root.count;
        replay();
    }
    void summary(){
        auto &root=total(find(""));
        size_t patched=0;
        for(const Dir &d:dirs)patched+=(d.flags&(heap|live))==(heap|live);
        string out="["+std::to_string(root.bytes)+','+std::to_string(root.issues)+','+std::to_string(root.count)+','+
                   std::to_string(patched)+','+std::to_string(opened[0])+','+std::to_string(opened[1])+','+
                   std::to_string(opened[2])+',';
        quoted(out,position);
        std::cout<<out<<']'<<std::endl;
    }
    void patch(const string &path, const Mapping &data, bool deep){
        std::vector<string> missing,reread;
        if(deep)drop(path);
        blocks(data.view(),[&](View payload){
            const uint32_t length=get<uint32_t>(payload,0);
            View rel=payload.substr(16,length&~partialBlock);
            string full=rel.empty()?path:join(path,rel);
            uint32_t id=find(full);
            if(!deep && id==none)return;
            string body;
            if(length&partialBlock){
                check(!deep);
                // A folder that was not read in full before has no rows to keep.
                if(get<uint32_t>(rows(dirs[id]),4)){ reread.push_back(full); return; }
                body=merge(rows(dirs[id]),payload,rel.size());
                if(body.empty()){ reread.push_back(full); return; }
            }else body=rekey(full,payload);
            // An unchanged folder still reports its subfolders without rows:
            // a save could come between the read and their walk.
            const bool same=id!=none && rows(dirs[id])==View(body);
            if(id!=none && !same){
                // A subfolder with the same name but another inode was replaced
                // as a whole. Its files changed without events of their own.
                std::unordered_map<View,uint64_t> keep;
                each(View(body),[&](const Row &r,uint32_t){ if(r.kind==1&&!r.issues)keep.emplace(r.name,r.inode); });
                std::vector<string> gone;
                each(rows(dirs[id]),[&](const Row &r,uint32_t){
                    if(r.kind!=1)return;
                    auto it=keep.find(r.name);
                    if(it==keep.end() || (r.inode && it->second && it->second!=r.inode))gone.push_back(join(full,r.name));
                });
                for(auto &child:gone)drop(child);
            }
            if(!same)put(body,!deep);
            if(deep)return;
            each(View(body),[&](const Row &r,uint32_t){
                if(r.kind==1 && !r.issues && find(join(full,r.name))==none)missing.push_back(join(full,r.name));
            });
        },true);
        invalidate(path);
        adopt();
        total(find(""));
        // New subfolders to walk, then folders that need a full read.
        string out="[";
        for(const auto *list:{&missing,&reread}){
            out+=list==&missing?"[":",[";
            for(size_t i=0;i<list->size();i++){
                if(i)out+=',';
                quoted(out,(*list)[i]);
            }
            out+=']';
        }
        std::cout<<out<<']'<<std::endl;
    }
    void query(const string &path,size_t offset,const string &filter){
        uint32_t id=find(path);
        if(id==none){std::cout<<"null"<<std::endl;return;}
        auto &d=total(id);
        string out="["+std::to_string(d.bytes)+','+std::to_string(d.issues)+','+std::to_string(d.count)+',';
        size_t count=show(id,0,offset,filter,out);
        std::cout<<out<<','<<count<<']'<<std::endl;
    }
    // Save what changed since the last call, then the position it reaches.
    void flush(const string &reached){
        string out;
        bool ok=true;
        if(!unsaved.empty() || !adopted.empty() || reached!=position){
            // Churn in one folder must not grow the log without bound.
            uint64_t current=0;
            for(const Dir &d:dirs)if(d.flags&heap)current+=d.size+16;
            if(log>=0 && logBytes>64*1024*1024 && logBytes>2*current+16){
                out=header();
                for(uint32_t id=0;id<dirs.size();id++)if(dirs[id].flags&heap || !(dirs[id].flags&live))changed(out,id);
                for(const auto &entry:hard)names(out,entry.first);
                frame(out,'C',reached);
                string target=file+".log",tmp=target+".tmp";
                int fd=open(tmp.c_str(),O_RDWR|O_CREAT|O_TRUNC|O_NOFOLLOW,0600);
                ok=fd>=0 && writeAll(fd,out.data(),out.size()) && !rename(tmp.c_str(),target.c_str());
                if(ok){ close(log); log=fd; logBytes=out.size(); }
                else if(fd>=0){ close(fd); unlink(tmp.c_str()); }
            }else{
                for(uint32_t id:unsaved)changed(out,id);
                for(uint64_t inode:adopted)names(out,inode);
                frame(out,'C',reached);
                ok=append(out);
            }
            if(ok){ unsaved.clear(); adopted.clear(); position=reached; }
        }
        std::cout<<'['<<(ok?"true":"false")<<','<<logBytes<<']'<<std::endl;
    }
};
int main(int argc,char **argv) {
    if(argc!=2)return 2;
    try {
        std::ios::sync_with_stdio(false);std::cin.tie(nullptr);
        setlocale(LC_CTYPE,"en_US.UTF-8");
        Mapping base(argv[1],true);
        Index index(base,argv[1]);
        index.summary();
        string line;
        while(std::getline(std::cin,line)){
            auto a=line.find(' '),b=line.find(' ',a+1);
            check(a!=string::npos && b!=string::npos && a>0);
            auto path=decode(View(line).substr(a+1,b-a-1));
            auto tail=decode(View(line).substr(b+1));
            if(line[0]=='Q')index.query(path,std::stoul(line.substr(1,a-1)),tail);
            else if(line[0]=='F')index.flush(path);
            else {check(line[0]=='P'||line[0]=='D');Mapping changes(tail.c_str());index.patch(path,changes,line[0]=='D');}
        }
    } catch(...) {return 1;}
    return 0;
}
