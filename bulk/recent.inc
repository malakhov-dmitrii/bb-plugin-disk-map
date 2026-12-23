// The directory entry of an APFS firmlink identifies the system-volume
// side. Opening it resolves to a different directory on the data volume.
// Only the kernel's SF_FIRMLINK flag may establish this *pair*. A change
// of either id, the path or the target's birth time invalidates the pair.
struct Firmlink {
    uint64_t entry, target, seconds, nanoseconds;
    bool matches(uint64_t expected,const struct stat& st) const {
        return entry==expected && target==st.st_ino && S_ISDIR(st.st_mode) &&
               seconds==uint64_t(st.st_birthtimespec.tv_sec) &&
               nanoseconds==uint64_t(st.st_birthtimespec.tv_nsec);
    }
};

// A process-private list of recently changed accessible names. Members are
// hints for fresh observations, never values used to update the exported map.
struct RecentNames {
    struct Candidate{std::string name;uint64_t inode,bytes;uint32_t links;};
    using List=std::vector<Candidate>;
    std::unordered_map<std::string,List> folders;
    std::unordered_map<std::string,Firmlink> firmlinks;
    static constexpr size_t maxLinks=64;
    time_t cutoff=0;
    size_t tracked=0,checked=0,extra=0;
    bool full=false;
    double elapsed=0;
    std::mutex mutex;
    void begin(unsigned seconds){
        folders.clear();tracked=0;full=false;checked=extra=0;elapsed=0;
        firmlinks.clear();
        cutoff=seconds?time(nullptr)-seconds:0;
    }
    bool matches(const std::string& path,uint64_t expected,const struct stat& st)const{
        auto link=firmlinks.find(path);
        if(link!=firmlinks.end())return link->second.matches(expected,st);
        return !expected||st.st_ino==expected;
    }
    void add(const Batch& dir,const char *name,const Child& row,const Entry *entry){
        if(row.kind==directory&&!row.issue&&row.inode&&entry&&
           (entry->returned.commonattr&ATTR_CMN_FLAGS)&&(entry->flags&SF_FIRMLINK)){
            struct stat st{};
            if(fstatat(dir.fd,name,&st,AT_SYMLINK_NOFOLLOW)||!S_ISDIR(st.st_mode)||
               !st.st_ino||(st.st_flags&SF_DATALESS)||st.st_ino==row.inode)return;
            auto path=dir.path.empty()?std::string(name,row.length):dir.path+"/"+std::string(name,row.length);
            std::lock_guard lock(mutex);
            if(firmlinks.size()<maxLinks)firmlinks.emplace(std::move(path),Firmlink{
                row.inode,st.st_ino,uint64_t(st.st_birthtimespec.tv_sec),uint64_t(st.st_birthtimespec.tv_nsec)});
            return;
        }
        if(!cutoff||row.kind!=file||row.issue||!row.inode||!entry)return;
        if(!(entry->returned.commonattr&ATTR_CMN_CHGTIME) || entry->changed.tv_sec<cutoff)return;
        std::lock_guard guard(mutex);
        if(tracked>=160000){full=true;return;}
        folders[dir.path].push_back({std::string(name,row.length),row.inode,row.bytes,row.links});
        tracked++;
    }
    template<class Targets> void mark(const Options& opts,Targets& dirty){
        checked=0;extra=0;elapsed=0;
        if(folders.empty())return;
        const auto start=std::chrono::steady_clock::now();
        // Verify from the original directory hierarchy with its access checks.
        // fstatat never follows an entry's symlink. Any mismatch causes the
        // normal reader to re-enumerate the folder, including affected aliases.
        std::vector<decltype(folders)::const_iterator> todo;
        for(auto it=folders.cbegin();it!=folders.cend();++it)
            if(!dirty.folders.count(it->first))todo.push_back(it);
        std::atomic<size_t> next{0},visits{0};
        std::atomic<bool> interrupted{false};
        std::vector<unsigned char> changed(todo.size(),0);
        auto worker=[&]{
            try{
                for(;;){
                    size_t pos=next.fetch_add(1);
                    if(pos>=todo.size()||interrupted.load())break;
                    auto it=todo[pos];
                    Batch folder;folder.path=it->first;
                    if(!openRequested(opts,folder)){changed[pos]=1;continue;}
                    for(auto& item:it->second){
                        struct stat st{};
                        visits.fetch_add(1,std::memory_order_relaxed);
                        if(readMetadata([&]{return fstatat(folder.fd,item.name.c_str(),&st,AT_SYMLINK_NOFOLLOW);})
                          ||!S_ISREG(st.st_mode)||st.st_dev!=opts.device||st.st_ino!=item.inode
                          ||st.st_nlink!=item.links||st.st_blocks*512ULL!=item.bytes||(st.st_flags&SF_DATALESS)){
                            changed[pos]=1;break;
                        }
                    }
                }
            }catch(...){interrupted=true;}
        };
        std::vector<std::thread> readers;
        for(int i=0;i<5 && size_t(i+1)<todo.size();i++)readers.emplace_back(worker);
        worker();
        for(auto &t:readers)t.join();
        if(interrupted.load())throw Interrupted{};
        for(size_t i=0;i<todo.size();i++)if(changed[i]){dirty.add(todo[i]->first,false);++extra;}
        checked=visits.load();
        elapsed=std::chrono::duration<double>(std::chrono::steady_clock::now()-start).count();
    }
};
static RecentNames recent;

