#pragma once

#include <dirent.h>
#include <dispatch/dispatch.h>
#include <fcntl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace prefetch {

static bool startupAPFS(int fd, dev_t device) {
    struct stat root;
    struct statfs volume;
    return !stat("/", &root) && device == root.st_dev && !fstatfs(fd, &volume) &&
           !std::strcmp(volume.f_fstypename, "apfs");
}

// An APFS directory can have tens of thousands of scattered file records.
// Fetch metadata in inode order to warm the kernel cache. No hint, including
// a failed lookup, contributes a row or a size to the actual catalogue.
struct Hint { ino_t inode; uint32_t offset; };

struct ReadAhead {
    int fd;
    std::string names;
    std::vector<Hint> files;
    std::atomic<size_t> next{0};

    static void run(void *ctx, size_t) {
        auto &job = *static_cast<ReadAhead *>(ctx);
        constexpr size_t chunk = 64;
        for (;;) {
            size_t start = job.next.fetch_add(chunk, std::memory_order_relaxed);
            if (start >= job.files.size()) return;
            size_t end = std::min(start + chunk, job.files.size());
            for (size_t i = start; i < end; ++i) {
                struct stat unused;
                if (fstatat(job.fd, job.names.data() + job.files[i].offset, &unused, AT_SYMLINK_NOFOLLOW) &&
                    errno == EINTR) {
                    job.next.store(job.files.size(), std::memory_order_relaxed);
                    return;
                }
            }
        }
    }
};

template<class Excluded>
void regularFiles(int dir, int flags, unsigned workers, Excluded excluded) {
    // Only one large folder can use extra workers or buffers at a time.
    static std::mutex active;
    std::unique_lock lock(active, std::try_to_lock);
    if (!lock) return;

    // readdir must not share an open file description with getattrlistbulk.
    int fd = openat(dir, ".", flags);
    if (fd < 0) return;
    std::unique_ptr<DIR, decltype(&closedir)> stream(fdopendir(fd), closedir);
    if (!stream) { close(fd); return; }
    ReadAhead job{dir, {}, {}};
    constexpr size_t maxFiles = 128 * 1024, maxNames = 8 * 1024 * 1024;
    while (auto *entry = readdir(stream.get())) {
        if (entry->d_type != DT_REG || excluded(entry->d_name, entry->d_namlen)) continue;
        size_t length = entry->d_namlen + 1u;
        if (job.files.size() == maxFiles || job.names.size() + length > maxNames) break;
        job.files.push_back({entry->d_ino, static_cast<uint32_t>(job.names.size())});
        job.names.append(entry->d_name, length);
    }
    stream.reset();
    if (job.files.size() < 4096) return;
    std::sort(job.files.begin(), job.files.end(), [](const Hint &a, const Hint &b) { return a.inode < b.inode; });
    dispatch_apply_f(std::min(workers, 4u), DISPATCH_APPLY_AUTO, &job, ReadAhead::run);
}
} // namespace prefetch
