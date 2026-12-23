// One live FSEvents stream. stdin is a lifeline owned by the parent.
#include <CoreServices/CoreServices.h>
#include <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static pid_t owner;

// Separate from the callback queue: closing stdin must work even when the
// consumer has stopped draining stdout, or fseventsd is slow to start.
static void *lifeline(void *unused) {
    (void)unused;
    struct pollfd pipe = { .fd = STDIN_FILENO, .events = POLLIN };
    while (getppid() == owner && owner > 1) {
        int result = poll(&pipe, 1, 1000);
        if (result < 0 && errno != EINTR) break;
        if (result > 0) {
            char discard[256];
            if (pipe.revents & (POLLHUP | POLLERR | POLLNVAL)) break;
            if (read(STDIN_FILENO, discard, sizeof discard) <= 0) break;
        }
    }
    _exit(0);
}

static void path_json(const char *name) {
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)name; *p; p++) {
        if (*p < 32) printf("\\u%04x", *p);
        else {
            if (*p == '"' || *p == '\\') putchar('\\');
            putchar(*p);
        }
    }
    putchar('"');
}

static void events(ConstFSEventStreamRef stream, void *context, size_t count,
                   void *paths, const FSEventStreamEventFlags flags[],
                   const FSEventStreamEventId ids[]) {
    (void)stream;
    (void)context;
    const FSEventStreamEventFlags reset =
        kFSEventStreamEventFlagUserDropped |
        kFSEventStreamEventFlagKernelDropped | kFSEventStreamEventFlagEventIdsWrapped |
        kFSEventStreamEventFlagRootChanged;
    for (size_t i = 0; i < count; i++) {
        if ((flags[i] & reset) ||
            ((flags[i] & kFSEventStreamEventFlagMustScanSubDirs) && !*((char **)paths)[i])) {
            printf("[\"reset\",\"%" PRIu64 "\",%" PRIu32 "]\n", ids[i], flags[i]);
        } else if (flags[i] & kFSEventStreamEventFlagHistoryDone) {
            printf("[\"history\",\"%" PRIu64 "\"]\n", ids[i]);
        } else {
            printf("[\"change\",\"%" PRIu64 "\",", ids[i]);
            path_json(((char **)paths)[i]);
            printf(",%" PRIu32 "]\n", flags[i]);
        }
    }
    if (fflush(stdout) || ferror(stdout)) _exit(1);
}

int main(int argc, char **argv) {
    if (argc < 2 || argc > 3 || argv[1][0] != '/') return 2;
    FSEventStreamEventId since = kFSEventStreamEventIdSinceNow;
    if (argc == 3) {
        if (!*argv[2] || argv[2][strspn(argv[2], "0123456789")]) return 2;
        errno = 0;
        since = strtoull(argv[2], NULL, 10);
        if (errno || since == kFSEventStreamEventIdSinceNow) return 2;
    }
    owner = getppid();
    pthread_t guard;
    if (pthread_create(&guard, NULL, lifeline, NULL)) return 1;
    int fd = open(argv[1], O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC);
    if (fd < 0) { perror("watch directory"); return 1; }
    close(fd);
    CFStringRef root = CFStringCreateWithFileSystemRepresentation(NULL, argv[1]);
    if (!root) return 2;
    CFArrayRef roots = CFArrayCreate(NULL, (const void **)&root, 1, &kCFTypeArrayCallBacks);
    CFRelease(root);
    if (!roots) return 1;

    FSEventStreamEventId before = FSEventsGetCurrentEventId();
    if (!before) { fputs("No FSEvents cursor\n", stderr); return 1; }
    int invalid = argc == 3 && since > before;
    FSEventStreamRef stream = FSEventStreamCreate(NULL, events, NULL, roots,
        invalid ? kFSEventStreamEventIdSinceNow : since, 0.3,
        kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagWatchRoot |
        kFSEventStreamCreateFlagNoDefer);
    CFRelease(roots);
    if (!stream) return 1;
    // The main queue cannot deliver callbacks before ready is flushed.
    FSEventStreamSetDispatchQueue(stream, dispatch_get_main_queue());
    if (!FSEventStreamStart(stream)) { fputs("FSEvents unavailable\n", stderr); return 1; }
    printf("[\"ready\",\"%" PRIu64 "\"]\n", before);
    if (invalid) printf("[\"reset\",\"%" PRIu64 "\"]\n", before);
    if (fflush(stdout)) return 1;
    dispatch_main();
}
