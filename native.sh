# Builds the four helpers in bin/ for Apple Silicon and Intel. The results are
# committed: BB runs no install scripts, and most Macs have no compiler.
set -e
cd "$(dirname "$0")"
mkdir -p bin
flags="-O3 -Wall -Wextra -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 -Wl,-x"
services="-framework CoreServices -framework CoreFoundation"
clang++ -std=c++17 $flags -pthread -o bin/catalog catalog.cpp
clang++ -std=c++20 $flags -o bin/tree tree.cpp
clang $flags -o bin/events events.c $services
clang++ -std=c++20 $flags -pthread -o bin/provider bulk/provider.cpp $services
