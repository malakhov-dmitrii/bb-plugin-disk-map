// Native macOS directory catalog. One binary block per directory, root first.
// Hard links are counted once for progress only. The catalog preserves raw sizes.
#include <sys/attr.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/vnode.h>
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>
#include "prefetch.hpp"

namespace {
constexpr size_t limit = 64 * 1024 * 1024;
constexpr int dirFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY;
enum Kind : uint8_t { absent = 0, directory = 1, file = 2, link = 3 };
// An update block with this bit in its path length holds only the requested
// names of a folder. A row of kind `absent` is a name that no longer exists.
constexpr uint32_t partialBlock = UINT32_C(1) << 31;

// The protocol has no padding. Apple Silicon and Intel macOS are little endian.
#pragma pack(push, 1)
struct Header {
    uint32_t payload, pathLength, issues;
    uint64_t ownBytes;
};
struct Child {
    uint16_t length;
    Kind kind;
    uint8_t issue;
    uint64_t bytes, inode;
    uint32_t links;
};
#pragma pack(pop)
static_assert(sizeof(Header) == 20 && sizeof(Child) == 24);

// With FSOPT_PACK_INVAL_ATTRS Darwin still packs either the directory group
// or the file group, never both. Individual fields are 4-byte aligned.
#pragma pack(push, 4)
struct Entry {
    uint32_t length;
    attribute_set_t returned;
    uint32_t error;
    attrreference_t name;
    fsobj_type_t type;
#ifdef DISK_MAP_BULK
    timespec changed;
#endif
    uint32_t flags;
    uint64_t id;
    union {
        uint32_t mount;
        struct { uint32_t links; off_t bytes; } file;
    } data;
};
#pragma pack(pop)

[[noreturn]] void fail(const char *message) {
    std::fprintf(stderr, "catalog: %s\n", message);
    std::_Exit(1);
}

// A transient signal can interrupt a read. On macOS an unresponsive file
// system can also return EINTR repeatedly, several seconds per directory.
// Never publish that as an empty folder or advance the watch cursor past it.
struct Interrupted {};
template<class Read> int readMetadata(Read read) {
    int result = read();
    if (result < 0 && errno == EINTR) {
        result = read();
        if (result < 0 && errno == EINTR) throw Interrupted{};
    }
    return result;
}

int openDirectory(int parent, const char *path) {
    return readMetadata([&] { return openat(parent, path, dirFlags); });
}

struct Options {
    int root = -1;
    dev_t device{};
    std::string path, exclude;
    uint64_t excludeInode = 0;
    bool shallow = false, progress = false, batch = false;
    bool readAhead = false;
    unsigned threads = 0;
    // A folder with more entries than this is updated by name, not read again.
    // Reading 4096 entries takes about 0.15 s, 100 000 entries about 4 s.
    uint32_t partial = 4096;
};

// Firmlinks such as /Users share st_dev with /System/Volumes/Data. Avoid the
// duplicate tree, automounts and other volumes before trying to open them.
bool excluded(std::string_view parent, std::string_view name, const std::string &exclude) {
    auto same = [](std::string_view a, std::string_view b) {
        return a.size() == b.size() && !strncasecmp(a.data(), b.data(), a.size());
    };
    if (parent == "/" || same(parent, "/System/Volumes/Data")) {
        if (same(name, "Volumes") || same(name, "home") || same(name, "dev")) return true;
    }
    if (same(parent, "/System") && same(name, "Volumes")) return true;
    size_t split = parent == "/" ? 0 : parent.size();
    return exclude.size() == split + 1 + name.size() && exclude[split] == '/' &&
           exclude.compare(0, split, parent.data(), split) == 0 &&
           exclude.compare(split + 1, name.size(), name) == 0;
}

// Each queued item is one directory's remaining child names, packed as C
// strings. A worker takes one name, so even a single busy subtree shares work.
struct Batch {
    int fd = -1;
    std::string path, children;
    size_t next = 0;
    uint64_t objects = 0, subdirs = 0, bytes = 0;
    ~Batch() { if (fd >= 0) close(fd); }
    size_t footprint() const { return sizeof(Batch) + path.capacity() + children.capacity(); }
};

// Only non-empty multiply-linked files use slots. No path strings, no per-file
// heap allocations. One inode namespace because a scan stays on one device.
class HardLinks {
    std::mutex mutex;
    std::vector<uint64_t> table;
    size_t count = 0;

    uint64_t &slot(uint64_t id) {
        const size_t mask = table.size() - 1;
        size_t i = ((id ^ (id >> 32)) * UINT64_C(11400714819323198485)) & mask;
        while (table[i] && table[i] != id) i = (i + 1) & mask;
        return table[i];
    }
public:
    bool first(uint64_t id) {
        std::lock_guard lock(mutex);
        if (count * 2 >= table.size()) {
            if (table.size() >= limit / sizeof(uint64_t)) fail("hard link table exceeds 64 MiB");
            std::vector<uint64_t> old(table.empty() ? 256 : table.size() * 2);
            table.swap(old);
            for (uint64_t key : old) if (key) slot(key) = key;
        }
        auto &cell = slot(id);
        if (cell) return false;
        cell = id;
        ++count;
        return true;
    }
};

struct Progress {
    uint64_t objects = 1, folders = 0, pending = 1, bytes = 0;
    std::chrono::steady_clock::time_point next{};

    void update(const Batch &batch) {
        objects += batch.objects;
        ++folders;
        pending += batch.subdirs;
        --pending;
        bytes += batch.bytes;
        const auto now = std::chrono::steady_clock::now();
        if (pending && now < next) return;
        next = now + std::chrono::milliseconds(200);
        std::string top;
        for (unsigned char c : batch.path) {
            if (c == '/') break;
            if (c < 32) {
                char escaped[7];
                std::snprintf(escaped, sizeof(escaped), "\\u%04x", c);
                top += escaped;
            } else {
                if (c == '"' || c == '\\') top += '\\';
                top += static_cast<char>(c);
            }
        }
        std::fprintf(stderr, "[\"progress\",%llu,%llu,%llu,%llu,\"%s\"]\n",
                     objects, folders, pending, bytes, top.c_str());
    }
};

// Every worker walks its own subtree depth first, which keeps its reads in
// one region of the volume. An idle worker steals the oldest queued folder,
// that is the largest remaining subtree, from another worker.
class Work {
    struct Queue {
        std::mutex mutex;
        std::deque<std::shared_ptr<Batch>> items;
    };
    std::vector<Queue> queues;
    std::mutex mutex;
    std::condition_variable changed;
    std::atomic<size_t> memory{0};
    std::atomic<int64_t> unfinished{1}; // the root
    std::atomic<int> sleeping{0};
    bool report;
    Progress progress;

    std::shared_ptr<Batch> pop(Queue &queue, bool newest, const char *&name) {
        std::lock_guard lock(queue.mutex);
        if (queue.items.empty()) return {};
        auto batch = newest ? queue.items.back() : queue.items.front();
        name = batch->children.data() + batch->next;
        batch->next += std::strlen(name) + 1;
        if (batch->next == batch->children.size()) {
            memory -= batch->footprint();
            if (newest) queue.items.pop_back();
            else queue.items.pop_front();
        }
        return batch;
    }
public:
    HardLinks links;
    Work(bool reportProgress, unsigned workers) : queues(workers), report(reportProgress) {}

    std::shared_ptr<Batch> take(unsigned self, const char *&name) {
        for (;;) {
            if (auto batch = pop(queues[self], true, name)) return batch;
            for (size_t i = 1; i < queues.size(); ++i)
                if (auto batch = pop(queues[(self + i) % queues.size()], false, name)) return batch;
            std::unique_lock lock(mutex);
            if (!unfinished) return {};
            // A short timed wait replaces an exact wake-up protocol.
            ++sleeping;
            changed.wait_for(lock, std::chrono::milliseconds(1));
            --sleeping;
        }
    }

    void finish(unsigned self, std::shared_ptr<Batch> batch) {
        const int64_t added = static_cast<int64_t>(batch->subdirs);
        if (report) {
            std::lock_guard lock(mutex);
            progress.update(*batch);
        }
        // Count the children before another worker can take and finish them.
        const int64_t left = unfinished.fetch_add(added - 1) + added - 1;
        if (added) {
            Queue &queue = queues[self];
            std::lock_guard lock(queue.mutex);
            // A deep tree must not consume one file descriptor per level.
            if (queue.items.size() >= 16) {
                close(batch->fd);
                batch->fd = -1;
            }
            if ((memory += batch->footprint()) > limit) fail("pending directories exceed 64 MiB");
            queue.items.push_back(std::move(batch));
        }
        if (!left || sleeping) {
            std::lock_guard lock(mutex);
            changed.notify_all();
        }
    }
};

// Most opens use a still-open parent. If that handle was released, walk long
// paths in pieces to avoid PATH_MAX and reject symlinks in every component.
int reopen(const Options &opt, const std::string &relative) {
    if (relative.size() < PATH_MAX) return openDirectory(opt.root, relative.c_str());
    int fd = dup(opt.root);
    size_t start = 0;
    while (fd >= 0) {
        size_t end = relative.find('/', start);
        int next = openDirectory(fd, relative.substr(start, end - start).c_str());
        close(fd);
        if (end == std::string::npos) return next;
        fd = next;
        start = end + 1;
    }
    return -1;
}

struct Request {
    std::string path;
    std::vector<std::string> names;
    bool whole = true;
};

// Consume all requests before writing to the pipe. A zero-length record is
// the root. A record that starts with '/' names a changed entry of the folder
// before it. Empty stdin means no requests. Never publish a truncated batch.
std::vector<Request> requests() {
    std::vector<Request> list;
    std::unordered_map<std::string, size_t> known;
    std::string item;
    size_t bytes = 0, folders = 0, current = 0;
    bool named = false;
    for (int c; (c = std::getc(stdin)) != EOF;) {
        if (++bytes > 8 * 1024 * 1024) fail("batch too large");
        if (c) {
            item += static_cast<char>(c);
            continue;
        }
        if (!item.empty() && item.front() == '/') {
            if (list.empty()) fail("incomplete batch");
            list[current].names.push_back(item.substr(1));
            named = true;
        } else {
            // A folder asked for twice is read whole unless every request names entries.
            if (!list.empty() && !named) list[current].whole = true;
            if (++folders > 2048) fail("batch too large");
            auto [at, added] = known.try_emplace(item, list.size());
            if (added) list.push_back({item, {}, false});
            current = at->second;
            named = false;
        }
        item.clear();
    }
    if (!item.empty() || std::ferror(stdin)) fail("incomplete batch");
    if (!list.empty() && !named) list[current].whole = true;
    return list;
}

// The entry count macOS keeps for a folder. Zero when it is not known.
uint32_t entries(int fd) {
    attrlist request{};
    request.bitmapcount = ATTR_BIT_MAP_COUNT;
    request.dirattr = ATTR_DIR_ENTRYCOUNT;
#pragma pack(push, 4)
    struct { uint32_t length, count; } reply{};
#pragma pack(pop)
    return fgetattrlist(fd, &request, &reply, sizeof reply, 0) || reply.length < sizeof reply ? 0 : reply.count;
}

// Watcher paths may already be stale. Validate *every* component before
// entering it, including intermediate symlinks and APFS volume aliases.
bool openRequested(const Options &opt, Batch &batch) {
    const auto &path = batch.path;
    if (path.empty()) {
        batch.fd = dup(opt.root);
        return batch.fd >= 0;
    }
    if (path.front() == '/' || path.back() == '/') return false;
    std::string parent = opt.path;
    for (size_t start = 0; ; ) {
        size_t end = path.find('/', start);
        std::string name = path.substr(start, end - start);
        const int fd = batch.fd < 0 ? opt.root : batch.fd;
        struct stat st, current;
        if (name.empty() || name == "." || name == ".." || excluded(parent, name, opt.exclude) ||
            readMetadata([&] { return fstatat(fd, name.c_str(), &st, AT_SYMLINK_NOFOLLOW); }) || !S_ISDIR(st.st_mode) ||
            st.st_dev != opt.device || (st.st_flags & SF_DATALESS) ||
            (opt.excludeInode && st.st_ino == opt.excludeInode)) return false;
        int next = openDirectory(fd, name.c_str());
        if (batch.fd >= 0) close(batch.fd);
        batch.fd = next; // also closed on interruption
        if (next < 0 || readMetadata([&] { return fstat(next, &current); }) ||
            current.st_dev != st.st_dev || current.st_ino != st.st_ino || (current.st_flags & SF_DATALESS)) return false;
        if (end == std::string::npos) return true;
        if (parent != "/") parent += '/';
        parent += name;
        start = end + 1;
    }
}

// Blocks are complete in a worker's buffer before one write publishes them.
void publish(std::string &out) {
    static std::mutex mutex;
    std::lock_guard lock(mutex);
#ifdef DISK_MAP_BULK
    if (!out.empty()) providerCapture(std::move(out));
#else
    for (size_t done = 0; done < out.size();) {
        ssize_t n = write(STDOUT_FILENO, out.data() + done, out.size() - done);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) fail("write");
        done += static_cast<size_t>(n);
    }
#endif
    out.clear();
}

#ifdef DISK_MAP_BULK
#include "bulk/recent.inc"
#endif
class Scanner {
    const Options &opt;
    Work &work;
    const unsigned self;
    std::string absolute, block, out;
    Header header{};
    std::vector<char> buffer = std::vector<char>(64 * 1024);
    attrlist attrs{};

    Child describe(int fd, const char *name, uint16_t len, const Entry *item) {
        const bool known = item && (item->returned.commonattr & ATTR_CMN_OBJTYPE);
        Child row{len, known && item->type == VDIR ? directory :
                       known && item->type == VLNK ? link : file, 1, 0, 0, 0};
        if (excluded(absolute, {name, len}, opt.exclude)) return row;
        if (item && (item->returned.commonattr & ATTR_CMN_ERROR) && item->error) return row;
        const bool flags = item && (item->returned.commonattr & ATTR_CMN_FLAGS);
        if (flags && (item->flags & SF_DATALESS)) return row;
        if (known && flags && row.kind == directory && (item->returned.dirattr & ATTR_DIR_MOUNTSTATUS)) {
            if (item->data.mount & (DIR_MNTSTATUS_MNTPOINT | DIR_MNTSTATUS_TRIGGER)) return row;
            if (item->returned.commonattr & ATTR_CMN_FILEID) row.inode = item->id;
        } else if (known && flags && row.kind != directory && item->length >= sizeof(Entry) &&
                   (item->returned.commonattr & ATTR_CMN_FILEID) && item->id &&
                   (item->returned.fileattr & attrs.fileattr) == attrs.fileattr && item->data.file.bytes >= 0) {
            row.inode = item->id;
            row.links = item->data.file.links;
            row.bytes = item->data.file.bytes;
        } else {
            struct stat st;
            if (readMetadata([&] { return fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW); }) || st.st_dev != opt.device ||
                (st.st_flags & SF_DATALESS)) return row;
            row.kind = S_ISDIR(st.st_mode) ? directory : S_ISLNK(st.st_mode) ? link : file;
            row.inode = st.st_ino;
            row.links = st.st_nlink;
            if (row.kind != directory) row.bytes = st.st_blocks * 512ULL;
        }
        // The very same cache directory can also appear under the Data volume.
        if (!opt.excludeInode || row.inode != opt.excludeInode) row.issue = 0;
        return row;
    }

    void add(Batch &batch, const char *name, size_t len, const Entry *entry) {
        if (!len || len > UINT16_MAX || std::memchr(name, '/', len) || std::memchr(name, 0, len)) {
            ++header.issues;
            return;
        }
        if (!std::strcmp(name, ".") || !std::strcmp(name, "..")) return;
        Child row = describe(batch.fd, name, static_cast<uint16_t>(len), entry);
#ifdef DISK_MAP_BULK
        if (!opt.batch) recent.add(batch, name, row, entry);
#endif
        ++batch.objects;
        if (opt.progress && row.bytes && (row.links <= 1 || !row.inode || work.links.first(row.inode)))
            batch.bytes += row.bytes;
        if (block.size() + sizeof(row) + len > limit) fail("directory block exceeds 64 MiB");
        block.append(reinterpret_cast<const char *>(&row), sizeof(row));
        block.append(name, len);
        if (row.kind == directory && !row.issue && !opt.shallow) {
            ++batch.subdirs;
            batch.children.append(name, len + 1);
        }
    }

    bool fallback(Batch &batch) {
        // Never mix readdir and getattrlistbulk on the same descriptor.
        int fd = openDirectory(batch.fd, ".");
        if (fd < 0) return false;
        std::unique_ptr<DIR, decltype(&closedir)> stream(fdopendir(fd), closedir);
        if (!stream) { close(fd); return false; }
        for (;;) {
            errno = 0;
            auto *entry = readdir(stream.get());
            if (!entry) break;
            add(batch, entry->d_name, entry->d_namlen, nullptr);
        }
        if (errno == EINTR) throw Interrupted{};
        return errno == 0;
    }

    bool enumerate(Batch &batch, bool large) {
        bool first = true;
        using Clock = std::chrono::steady_clock;
        const auto started = large ? Clock::now() : Clock::time_point{};
        for (;;) {
            int n = readMetadata([&] {
                return getattrlistbulk(batch.fd, &attrs, buffer.data(), buffer.size(), FSOPT_PACK_INVAL_ATTRS);
            });
            if (!n) return true;
            if (n < 0) {
                if (first && (errno == ENOTSUP || errno == EINVAL || errno == ERANGE)) return fallback(batch);
                return false;
            }
            if (first && large && Clock::now() - started > std::chrono::milliseconds(5)) {
                prefetch::regularFiles(batch.fd, dirFlags, opt.threads, [&](const char *name, size_t len) {
                    return excluded(absolute, {name, len}, opt.exclude);
                });
            }
            first = false;
            size_t pos = 0;
            for (int i = 0; i < n; ++i) {
                auto *item = reinterpret_cast<const Entry *>(buffer.data() + pos);
                if (buffer.size() - pos < sizeof(uint32_t) || item->length > buffer.size() - pos ||
                    item->length < offsetof(Entry, data) + sizeof(uint32_t)) return false;
                size_t offset = offsetof(Entry, name) + item->name.attr_dataoffset;
                size_t len = item->name.attr_length;
                if (!(item->returned.commonattr & ATTR_CMN_NAME) || offset >= item->length ||
                    !len || len > item->length - offset || buffer[pos + offset + len - 1]) {
                    ++header.issues;
                } else {
                    add(batch, buffer.data() + pos + offset, len - 1, item);
                }
                pos += item->length;
            }
        }
    }

    // Rows for the requested names only, from the same attributes as a full
    // read. False when only a full read gives the right answer: a folder
    // (a lookup by name goes through a firmlink or a mount, the listing does
    // not), another spelling of a stored name, or an entry that cannot be read.
    bool named(Batch &batch, const std::vector<std::string> &names) {
        std::unordered_set<std::string_view> done;
        for (const auto &name : names) {
            if (name.empty() || name.size() > NAME_MAX || name == "." || name == ".." ||
                name.find('/') != std::string::npos) return false;
            if (!done.insert(name).second) continue;
            alignas(8) char reply[sizeof(Entry) + NAME_MAX + 64];
            if (getattrlistat(batch.fd, name.c_str(), &attrs, reply, sizeof reply,
                              FSOPT_NOFOLLOW | FSOPT_PACK_INVAL_ATTRS)) {
                if (errno != ENOENT) return false;
                Child gone{static_cast<uint16_t>(name.size()), absent, 0, 0, 0, 0};
                block.append(reinterpret_cast<const char *>(&gone), sizeof(gone));
                block += name;
                continue;
            }
            auto *item = reinterpret_cast<const Entry *>(reply);
            if (item->length > sizeof reply || item->length < offsetof(Entry, data) + sizeof(uint32_t) ||
                !(item->returned.commonattr & ATTR_CMN_NAME) || !(item->returned.commonattr & ATTR_CMN_OBJTYPE))
                return false;
            size_t offset = offsetof(Entry, name) + item->name.attr_dataoffset;
            size_t len = item->name.attr_length;
            if (offset >= item->length || !len || len > item->length - offset || reply[offset + len - 1] ||
                std::string_view(reply + offset, len - 1) != name) return false;
            if (item->type == VDIR) return false;
            const uint32_t before = header.issues;
            add(batch, name.data(), name.size(), item);
            if (header.issues != before) return false;
        }
        return true;
    }

public:
    Scanner(const Options &options, Work &queue, unsigned index) : opt(options), work(queue), self(index) {
        attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
        attrs.commonattr = ATTR_BULK_REQUIRED | ATTR_CMN_ERROR | ATTR_CMN_OBJTYPE | ATTR_CMN_FLAGS | ATTR_CMN_FILEID;
#ifdef DISK_MAP_BULK
        attrs.commonattr |= ATTR_CMN_CHGTIME;
#endif
        attrs.dirattr = ATTR_DIR_MOUNTSTATUS;
        attrs.fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE;
    }
    ~Scanner() { publish(out); }

    void process(std::shared_ptr<Batch> batch, const Request *request = nullptr) {
        const bool root = batch->path.empty();
        absolute = opt.path;
        if (!root) {
            if (absolute != "/") absolute += '/';
            absolute += batch->path;
        }
        header = {0, static_cast<uint32_t>(batch->path.size()), 0, 0};
        block.assign(sizeof(header), '\0');
        block += batch->path;
        struct stat st;
        if (batch->fd < 0 || readMetadata([&] { return fstat(batch->fd, &st); }) ||
            st.st_dev != opt.device || (st.st_flags & SF_DATALESS)) {
            ++header.issues;
        } else {
            header.ownBytes = st.st_blocks * 512ULL;
            batch->bytes = header.ownBytes;
            const size_t start = block.size();
            if (request && !request->whole && entries(batch->fd) > opt.partial && named(*batch, request->names)) {
                header.pathLength |= partialBlock;
            } else {
                block.resize(start);
                header.issues = 0;
                // Link count saturates on large APFS directories. It is only
                // a performance hint: always enumerate through the final zero.
                if (!enumerate(*batch, opt.readAhead && st.st_nlink == UINT16_MAX)) ++header.issues;
            }
        }
#ifndef DISK_MAP_BULK
        // A patch omits an unreadable folder. A new generation needs its issue block.
        if (opt.batch && header.issues) return;
#endif
        if (root && header.issues) fail("cannot read root directory");
        header.payload = static_cast<uint32_t>(block.size() - sizeof(uint32_t));
        std::memcpy(block.data(), &header, sizeof(header));
        out += block;
        if (root || opt.batch || out.size() >= 1024 * 1024) publish(out);
        if (!opt.batch) work.finish(self, std::move(batch));
    }

    void run() try {
        const char *name;
        while (auto parent = work.take(self, name)) {
            auto batch = std::make_shared<Batch>();
            batch->path = parent->path;
            if (!batch->path.empty()) batch->path += '/';
            batch->path += name;
            batch->fd = parent->fd >= 0 ? openDirectory(parent->fd, name) : reopen(opt, batch->path);
            // A missing descriptor would silently hide a readable folder.
            if (batch->fd < 0 && (errno == EMFILE || errno == ENFILE)) fail("out of file descriptors");
            parent.reset();
            process(std::move(batch));
        }
    } catch (const Interrupted &) {
        std::_Exit(2); // full generations are indivisible
    }
};

// Reads wait on the disk, so the walk uses every performance core.
unsigned workers() {
    int cores = 0;
    size_t size = sizeof(cores);
    if (sysctlbyname("hw.perflevel0.logicalcpu", &cores, &size, nullptr, 0) || cores < 1)
        cores = static_cast<int>(std::thread::hardware_concurrency());
    return static_cast<unsigned>(std::clamp(cores, 2, 8));
}
} // namespace

#ifdef DISK_MAP_BULK
static int walk_main(int argc, char **argv) try {
#else
int main(int argc, char **argv) try {
#endif
    if (argc < 2 || argv[1][0] != '/')
        fail("usage: catalog /folder [--shallow|--batch] [--progress] [--exclude /folder] [--threads N] [--partial N]");
    Options opt;
    for (int i = 2; i < argc; ++i) {
        if (!std::strcmp(argv[i], "--shallow")) opt.shallow = true;
        else if (!std::strcmp(argv[i], "--batch")) opt.batch = opt.shallow = true;
        else if (!std::strcmp(argv[i], "--progress")) opt.progress = true;
        else if (!std::strcmp(argv[i], "--exclude") && i + 1 < argc && argv[i + 1][0] == '/')
            opt.exclude = argv[++i];
        else if (!std::strcmp(argv[i], "--threads") && i + 1 < argc && std::atoi(argv[i + 1]) > 0 &&
                 std::atoi(argv[i + 1]) <= 64)
            opt.threads = static_cast<unsigned>(std::atoi(argv[++i]));
        else if (!std::strcmp(argv[i], "--partial") && i + 1 < argc && argv[i + 1][0] &&
                 !argv[i + 1][std::strspn(argv[i + 1], "0123456789")] && std::strlen(argv[i + 1]) < 10)
            opt.partial = static_cast<uint32_t>(std::atoi(argv[++i]));
        else fail("invalid options");
    }
    if (!opt.threads) opt.threads = workers();
    auto paths = opt.batch ? requests() : std::vector<Request>{};
    struct stat st;
    if (opt.batch) {
        opt.progress = false;
        if (paths.empty() || readMetadata([&] { return fstatat(AT_FDCWD, argv[1], &st, AT_SYMLINK_NOFOLLOW_ANY); }) ||
            !S_ISDIR(st.st_mode) || (st.st_flags & SF_DATALESS)) return 0;
    }
    opt.root = openDirectory(AT_FDCWD, argv[1]);
    char path[PATH_MAX];
    if (opt.root < 0 || readMetadata([&] { return fstat(opt.root, &st); }) ||
        readMetadata([&] { return fcntl(opt.root, F_GETPATH, path); }) < 0) {
        if (opt.batch) return 0;
        fail("cannot open root directory");
    }
    opt.path = path;
    opt.device = st.st_dev;
    opt.readAhead = !opt.shallow && opt.threads > 1 && prefetch::startupAPFS(opt.root, opt.device);
    if (!opt.exclude.empty()) {
        while (opt.exclude.size() > 1 && opt.exclude.back() == '/') opt.exclude.pop_back();
        if (opt.batch && (opt.exclude == "/" || opt.path.compare(0, opt.exclude.size() + 1, opt.exclude + "/") == 0))
            return 0;
        struct stat cache;
        if (!readMetadata([&] { return fstatat(AT_FDCWD, opt.exclude.c_str(), &cache, AT_SYMLINK_NOFOLLOW_ANY); }) &&
            cache.st_dev == opt.device && S_ISDIR(cache.st_mode)) opt.excludeInode = cache.st_ino;
        if (opt.path == opt.exclude || (opt.excludeInode && st.st_ino == opt.excludeInode)) {
            if (opt.batch) return 0;
            fail("root is excluded");
        }
    }
    bool interrupted = false;
    Work work(opt.progress, opt.threads);
    {
        Scanner mainScanner(opt, work, 0);
        if (opt.batch) {
            // Only complete directory blocks reach the parent. A failed
            // request must not prevent unrelated folders from updating.
            for (const auto &request : paths) try {
                auto batch = std::make_shared<Batch>();
                batch->path = request.path;
                if (openRequested(opt, *batch)) mainScanner.process(std::move(batch), &request);
            } catch (const Interrupted &) {
                interrupted = true;
            }
        } else {
            auto root = std::make_shared<Batch>();
            root->fd = dup(opt.root);
            mainScanner.process(std::move(root));
            if (!opt.shallow) {
                std::vector<std::thread> threads;
                for (unsigned i = 1; i < opt.threads; ++i)
                    threads.emplace_back([&, i] { Scanner(opt, work, i).run(); });
                mainScanner.run();
                for (auto &thread : threads) thread.join();
            }
        }
    }
    close(opt.root);
    return interrupted ? 2 : 0;
} catch (const Interrupted &) {
    return 2;
}
