#pragma once
#include "source.hpp"
#include "writes.hpp"

namespace dm {
// Only needed for aliases between a path supplied by FSEvents and the spelling
// on a case-insensitive or normalization-insensitive volume.
static bool equivalent(V x,V y) {
    auto name=[](V v){
        return CFStringCreateWithBytes(nullptr,reinterpret_cast<const UInt8*>(v.data()),
                                        v.size(),kCFStringEncodingUTF8,false);
    };
    auto a=name(x),b=name(y);
    bool match=a&&b&&CFStringCompare(a,b,kCFCompareNonliteral|kCFCompareCaseInsensitive)==0;
    if(a)CFRelease(a);
    if(b)CFRelease(b);
    return match;
}

// Traversal of a transaction-local directory graph. All output (including
// unchanged rows) is serialized into a fresh catalogue. No index is reused.
class Rebuild {
    const Base& base;
    DirectoryReader reader;
    Requested dirty;
    std::deque<std::string> changed;
    std::vector<V> output;
    std::vector<uint8_t> used;
    std::unordered_set<uint64_t> affected;
    std::unordered_map<std::string,std::vector<std::string>> ambiguous;
    std::string path;
    Report& report;
    void remember(V block){
        rows(block,[&](const Child& r,V){
            if(r.kind!=directory && r.inode && r.links>1)affected.insert(uint64_t(r.inode));
        });
    }
    void visit(unsigned depth,bool inherited,uint64_t expected){
        demand(depth<=1024 && path.size()<limit,"depth_limit");
        auto it=base.lookup.find(path);
        const bool known=it!=base.lookup.end();
        const auto request=dirty.folders.find(path);
        bool refresh=inherited||!known||request!=dirty.folders.end();
        bool recurse=inherited||!known||(request!=dirty.folders.end()&&request->second);
        V original=known?base.blocks[it->second]:V{};
        if(known){
            demand(!used[it->second],"duplicate_path");
            used[it->second]=refresh?2:1;
        }
        V block=original;
        std::unordered_map<V,uint64_t> oldKids;
        if(refresh){
            changed.emplace_back(reader.read(path,expected));
            ++report.reads;
            block=changed.back();
            if(block!=original){
                if(known){
                    remember(original);
                    rows(original,[&](const Child& c,V name){
                        if(c.kind==directory&&!c.issue)oldKids.emplace(name,uint64_t(c.inode));
                    });
                }
                remember(block);
            }
        }
        // A restored source rereads every folder that was changed or had
        // recent writes, even when an open writer has yet to emit an event.
        if(refresh||recent.folders.contains(path))report.remember(output.size());
        if(!recent.firmlinks.empty()){
            auto link=recent.firmlinks.find(path);
            if(link!=recent.firmlinks.end())report.firmlinks.emplace_back(output.size(),link->second);
        }
        output.push_back(block);
        auto check=ambiguous.find(path);
        rows(block,[&](const Child& row,V name){
            if(row.kind!=directory || row.issue)return;
            bool deep=recurse;
            if(refresh && block!=original){
                auto old=oldKids.find(name);
                if(old==oldKids.end()||!row.inode||old->second!=row.inode)deep=true;
            }
            if(check!=ambiguous.end() && !deep){
                for(const auto& candidate:check->second){
                    if(equivalent(name,candidate)){deep=true;break;}
                }
            }
            auto n=path.size();
            if(n)path.push_back('/');
            path.append(name);
            visit(depth+1,deep,row.inode);
            path.resize(n);
        });
    }
    bool findPeers(){
        // Deleted subtrees may be the only place where an inode was known
        // to have multiple names. A newly linked peer may still say nlink=1.
        for(size_t i=0;i<base.blocks.size();i++)if(!used[i])remember(base.blocks[i]);
        if(affected.empty())return false;
        bool again=false;
        for(size_t i=0;i<base.blocks.size();i++)if(used[i]==1){
            bool peer=false;
            rows(base.blocks[i],[&](const Child& row,V){
                if(row.kind!=directory && row.inode && affected.count(uint64_t(row.inode)))peer=true;
            });
            if(peer){
                dirty.add(std::string(keyOf(base.blocks[i])),false);
                again=true;++report.peers;
            }
        }
        return again;
    }
    void write(int fd){
        std::string stage;stage.reserve(1<<20);
        for(auto block:output){
            report.bytes+=block.size();
            if(block.size()>=(1<<20)){
                if(!stage.empty()){report.emit(fd,stage);stage.clear();}
                report.emit(fd,block);
            }else{
                stage.append(block);
                if(stage.size()>=(1<<20)){report.emit(fd,stage);stage.clear();}
            }
        }
        if(!stage.empty())report.emit(fd,stage);
        report.blocks=output.size();
    }
public:
    Rebuild(const Base& b,const Options& o,const Changes& paths,Report& stats,WriteHints& hints):base(b),reader(o),report(stats){
        dirty.absorb(b,paths);
        hints.mark(b,dirty);
        recent.mark(o,dirty);
        for(auto &target:dirty.added)ambiguous[up(target)].push_back(target.substr(target.find_last_of('/')+1));
        for(const auto &[target,all]:dirty.folders){
            if(!target.empty() && !b.lookup.count(target))
                ambiguous[up(target)].push_back(target.substr(target.find_last_of('/')+1));
        }
        output.reserve(b.blocks.size());
    }
    void exportTo(int fd){
        for(unsigned round=0;round<5;round++){
            ++report.rounds;
            report.recheck.clear();
            report.firmlinks.clear();
            output.clear();changed.clear();affected.clear();used.assign(base.blocks.size(),0);
            visit(0,false,0);
            if(!findPeers()){
                report.linked=affected.size();
                write(fd);
                return;
            }
        }
        throw Retry{"link_closure"};
    }
};
}
