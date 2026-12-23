#pragma once
#include <dispatch/dispatch.h>
#include <libproc.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <unistd.h>

namespace dm {
// Only this short-lived helper owns the source. Leaving the process releases
// the mapping, descriptors and watch together, even during a blocking scan.
// The parent never publishes a generation unless the helper replies in full.
class Budget {
    inline static pid_t parent = 0;
    static void pressure(void*) { _exit(75); }
    static void inspect(void*) {
        if (getppid() != parent) _exit(1);
        struct rusage_info_v4 info{};
        if (proc_pid_rusage(getpid(), RUSAGE_INFO_V4, reinterpret_cast<rusage_info_t*>(&info)))
            _exit(76);
        // Account for both mapped, resident pages and private/compressed memory.
        // Reserve headroom between the sampling threshold and the 700 MiB target.
        constexpr uint64_t limit = 680ull << 20;
        if (info.ri_resident_size >= limit || info.ri_phys_footprint >= limit) _exit(76);
    }
public:
    static void check() {
        int level = 0;
        size_t n = sizeof(level);
        if (sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &n, nullptr, 0) ||
            n != sizeof(level) || level != DISPATCH_MEMORYPRESSURE_NORMAL)
            pressure(nullptr);
        inspect(nullptr);
    }
    static void start() {
        parent = getppid();
        if (parent <= 1) _exit(1);
        auto queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
        auto warnings = dispatch_source_create(DISPATCH_SOURCE_TYPE_MEMORYPRESSURE, 0,
                          DISPATCH_MEMORYPRESSURE_WARN | DISPATCH_MEMORYPRESSURE_CRITICAL, queue);
        auto usage = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, queue);
        if (!warnings || !usage) pressure(nullptr);
        dispatch_source_set_event_handler_f(warnings, pressure);
        dispatch_source_set_event_handler_f(usage, inspect);
        dispatch_source_set_timer(usage, DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC, 5 * NSEC_PER_MSEC);
        // Both sources have process lifetime. Arm before checking for prior pressure.
        dispatch_resume(warnings);
        dispatch_resume(usage);
        check();
    }
};
}

