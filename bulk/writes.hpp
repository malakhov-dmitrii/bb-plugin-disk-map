#pragma once
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <vector>
#include <unordered_map>
#include <string>
#include <algorithm>

namespace dm {
// Hints only. An inode must also appear in a previously authorized directory
// block. No executable names, descriptor paths, command lines, arguments or
// file data are requested. The normal reader rechecks every candidate directory.
struct WriteHints {
    struct Entry {int64_t blocks;uint32_t links;};
    std::unordered_map<uint64_t,Entry> ids;
    unsigned incomplete=0;
    size_t reread=0;
    void collect(pid_t p,dev_t disk){
        if(p<=0||p==getpid())return;
        int need=proc_pidinfo(p,PROC_PIDLISTFDS,0,nullptr,0);
        if(need<=0||need>8*1024*1024){++incomplete;return;}
        std::vector<proc_fdinfo> list(size_t(need)/sizeof(proc_fdinfo)+32);
        int bytes=int(list.size()*sizeof(proc_fdinfo));
        int n=proc_pidinfo(p,PROC_PIDLISTFDS,0,list.data(),bytes);
        if(n<=0||n%sizeof(proc_fdinfo)||n>=bytes){++incomplete;return;}
        for(size_t i=0;i<size_t(n)/sizeof(proc_fdinfo);i++){
            const auto& fd=list[i];
            if(fd.proc_fdtype!=PROX_FDTYPE_VNODE)continue;
            vnode_fdinfo info{};
            if(proc_pidfdinfo(p,fd.proc_fd,PROC_PIDFDVNODEINFO,&info,sizeof(info))!=sizeof(info)){
                ++incomplete;continue;
            }
            const auto& st=info.pvi.vi_stat;
            if(!(info.pfi.fi_openflags & FWRITE)||!S_ISREG(st.vst_mode)||!st.vst_ino||
               st.vst_dev!=uint32_t(disk))continue;
            ids.insert_or_assign(st.vst_ino,Entry{st.vst_blocks,st.vst_nlink});
        }
    }
    void observe(const std::string& mode,dev_t disk,pid_t caller){
        if(mode=="off")return;
        // A write to a descriptor held by a *different* application may
        // have no file event until close. An old file can also predate
        // the time window. Use open writable inodes as additional hints.
        // Only this account and this volume. Never request names or paths.
        std::vector<pid_t> tasks(4096);
        const int bytes=int(tasks.size()*sizeof(pid_t));
        int got=proc_listpids(PROC_UID_ONLY,geteuid(),tasks.data(),bytes);
        if(got<=0 || got>=bytes || got%sizeof(pid_t)){
            ++incomplete;
            collect(caller,disk);
            return;
        }
        for(size_t i=0;i<size_t(got)/sizeof(pid_t);++i)
            collect(tasks[i],disk);
    }
    bool changed(const Child& row)const{
        if(row.kind==directory||row.issue||!row.inode)return false;
        auto it=ids.find(uint64_t(row.inode));
        if(it==ids.end())return false;
        const auto& file=it->second;
        return file.blocks<0 || uint64_t(file.blocks)*512!=row.bytes || row.links!=file.links;
    }
    // Do not trust data in inode hints for publication. Schedule a directory
    // read by the ordinary path from the logical tree, with all access checks.
    void mark(const Base& base,Requested& dirty){
        if(ids.empty())return;
        for(V record:base.blocks){
            bool diff=false;
            rows(record,[&](const Child& c,V){if(!diff && changed(c))diff=true;});
            if(diff){dirty.add(std::string(keyOf(record)),false);++reread;}
        }
    }
};
}
