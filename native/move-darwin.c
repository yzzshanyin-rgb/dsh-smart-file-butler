#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <sandbox.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

// Loaded in this short-lived process so the DSH Host never changes sandbox.
extern int sandbox_init_with_parameters(const char *, uint64_t, const char *const *, char **) __attribute__((weak_import));
extern int sandbox_check(pid_t, const char *, int, ...) __attribute__((weak_import));

enum { ROOT_FD = 3, SOURCE_FD = 4, MAX_COMPONENTS = 128 };
enum {
  OK = 0, SOURCE_CHANGED = 1, TARGET_EXISTS = 2, DENIED = 3, UNSUPPORTED = 4,
  CROSS_VOLUME = 5, UNCERTAIN = 6, SANDBOX_UNAVAILABLE = 7, SANDBOX_SETUP_FAILED = 8,
  INVALID_TARGET = 9,
};
enum { FILTER_NONE = 0, FILTER_PATH = 1 };

static bool relative_path(const char *path) {
  if (!*path || strlen(path) >= 1024) return false;
  for (const char *name = path;;) {
    const char *next = strchr(name, '/');
    size_t length = next ? (size_t)(next - name) : strlen(name);
    if (!length || (length == 1 && name[0] == '.') ||
        (length == 2 && name[0] == '.' && name[1] == '.')) return false;
    if (!next) return true;
    name = next + 1;
  }
}

static bool matches_path(int fd, const char *path) {
  char actual[1024];
  return fcntl(fd, F_GETPATH, actual) == 0 && strcmp(path, actual) == 0;
}

static void time_text(struct timespec time, char out[48]) {
  if (time.tv_sec > 0) {
    snprintf(out, 48, "%jd%09ld", (intmax_t)time.tv_sec, time.tv_nsec);
  } else if (time.tv_sec == 0) {
    snprintf(out, 48, "%ld", time.tv_nsec);
  } else if (time.tv_nsec == 0) {
    snprintf(out, 48, "%jd000000000", (intmax_t)time.tv_sec);
  } else if (time.tv_sec == -1) {
    snprintf(out, 48, "-%ld", 1000000000L - time.tv_nsec);
  } else {
    snprintf(out, 48, "%jd%09ld", (intmax_t)(time.tv_sec + 1), 1000000000L - time.tv_nsec);
  }
}

static bool format_fingerprint(const struct stat *st, char out[256]) {
  char modified[48], changed[48], birth[48];
  time_text(st->st_mtimespec, modified);
  time_text(st->st_ctimespec, changed);
  time_text(st->st_birthtimespec, birth);
  const int written = snprintf(out, 256, "%ju:%ju:%jd:%s:%s:%s",
    (uintmax_t)(uint32_t)st->st_dev, (uintmax_t)st->st_ino, (intmax_t)st->st_size,
    modified, changed, birth);
  return written > 0 && written < 256;
}

static int error_status(int error) {
  switch (error) {
    case EEXIST: case ENOTEMPTY: return TARGET_EXISTS;
    case EXDEV: return CROSS_VOLUME;
    case ENOTSUP: case ENOSYS: case EINVAL: return UNSUPPORTED;
    case ENOENT: case ENOTDIR: return SOURCE_CHANGED;
    default: return DENIED;
  }
}

static int open_directory(const char *path) {
  return openat(ROOT_FD, path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_CLOEXEC);
}

static int ensure_parent(char *path, dev_t device) {
  for (char *slash = strchr(path, '/'); slash; slash = strchr(slash + 1, '/')) {
    *slash = '\0';
    int folder = open_directory(path);
    if (folder < 0 && errno == ENOENT) {
      char *leaf = strrchr(path, '/');
      int parent = ROOT_FD;
      if (leaf) {
        *leaf = '\0';
        parent = open_directory(path);
        *leaf = '/';
      }
      if (parent < 0) return error_status(errno);
      const int made = mkdirat(parent, leaf ? leaf + 1 : path, 0700);
      const int cause = errno;
      if (parent != ROOT_FD) close(parent);
      if (made < 0 && cause != EEXIST) return error_status(cause);
      folder = open_directory(path);
    }
    if (folder < 0) return error_status(errno);
    struct stat info;
    const bool correct = fstat(folder, &info) == 0 && info.st_dev == device;
    close(folder);
    if (!correct) return CROSS_VOLUME;
    *slash = '/';
  }
  return OK;
}

static int restrict_writes(const char *root, const char *src, const char *dst) {
  // Each parent is allowed only mkdir-style creation at its exact location.
  // The kernel checks names both for rename and for a parent moved mid-operation.
  const char *parameters[2 * (MAX_COMPONENTS + 3) + 1] = {0};
  char names[MAX_COMPONENTS][16];
  char absolute[MAX_COMPONENTS][2048];
  char profile[16384];
  snprintf(profile, sizeof profile,
    "(version 1) (allow default) (deny file-write*) "
    "(allow file-write-unlink (literal (param \"SOURCE\"))) "
    "(allow file-write-create (literal (param \"TARGET\")))");
  parameters[0] = "SOURCE";
  parameters[1] = src;
  parameters[2] = "TARGET";
  parameters[3] = dst;
  const char *parent = dst + strlen(root) + 1;
  size_t count = 0;
  for (const char *slash = strchr(parent, '/'); slash; slash = strchr(slash + 1, '/')) {
    if (count == MAX_COMPONENTS) return INVALID_TARGET;
    snprintf(names[count], sizeof names[count], "DIR%zu", count);
    snprintf(absolute[count], sizeof absolute[count], "%.*s", (int)(slash - dst), dst);
    const size_t used = strlen(profile);
    const int written = snprintf(profile + used, sizeof profile - used,
      " (allow file-write-create (literal (param \"%s\")))", names[count]);
    if (written < 0 || (size_t)written >= sizeof profile - used) return INVALID_TARGET;
    parameters[4 + 2 * count] = names[count];
    parameters[5 + 2 * count] = absolute[count];
    count++;
  }
  if (!sandbox_init_with_parameters || !sandbox_check) return SANDBOX_UNAVAILABLE;
  parameters[4 + 2 * count] = NULL;
  char *error = NULL;
  errno = 0;
  const int result = sandbox_init_with_parameters(profile, 0, parameters, &error);
  const int cause = errno;
  const bool unavailable = cause == EPERM || cause == EACCES || cause == ENOSYS || cause == ENOTSUP ||
    (error && (strstr(error, "Operation not permitted") || strstr(error, "Permission denied")));
  if (error) sandbox_free_error(error);
  if (result != 0) return unavailable ? SANDBOX_UNAVAILABLE : SANDBOX_SETUP_FAILED;
  // Query the kernel without creating a probe file. Both operations on the
  // root itself must be denied by this per-operation profile.
  const pid_t self = getpid();
  if (sandbox_check(self, NULL, FILTER_NONE) != 1 ||
      sandbox_check(self, "file-write-create", FILTER_PATH, root) != 1 ||
      sandbox_check(self, "file-write-unlink", FILTER_PATH, root) != 1) return SANDBOX_SETUP_FAILED;
  return OK;
}

static bool supported_volume(const struct statfs *fs, long case_sensitive) {
  return (fs->f_flags & MNT_LOCAL) && !(fs->f_flags & MNT_RDONLY) &&
    (!strcmp(fs->f_fstypename, "apfs") || !strcmp(fs->f_fstypename, "hfs")) && case_sensitive == 0;
}

static int probe(const char *root) {
  if (!matches_path(ROOT_FD, root)) return SOURCE_CHANGED;
  struct statfs fs;
  if (fstatfs(ROOT_FD, &fs) < 0) return DENIED;
  const long case_sensitive = fpathconf(ROOT_FD, _PC_CASE_SENSITIVE);
  const bool writable = faccessat(ROOT_FD, ".", W_OK | X_OK, AT_EACCESS) == 0;
  char source[2048], target[2048];
  if (snprintf(source, sizeof source, "%s/.sfb-capability-source", root) >= (int)sizeof source ||
      snprintf(target, sizeof target, "%s/.sfb-capability-directory/target", root) >= (int)sizeof target) return INVALID_TARGET;
  const int sandbox = restrict_writes(root, source, target);
  printf("%s %ld %d %d %d %d %d\n", fs.f_fstypename, case_sensitive,
    !!(fs.f_flags & MNT_LOCAL), !!(fs.f_flags & MNT_REMOVABLE), !!(fs.f_flags & MNT_RDONLY), writable, sandbox == OK);
  if (!supported_volume(&fs, case_sensitive)) return UNSUPPORTED;
  if (sandbox != OK) return sandbox;
  return writable ? OK : DENIED;
}

int main(int argc, char **argv) {
  if (argc == 3 && !strcmp(argv[1], "--probe") && argv[2][0] == '/') return probe(argv[2]);
  if (argc != 5 || argv[1][0] != '/' || !relative_path(argv[2])) return DENIED;
  if (!relative_path(argv[3])) return INVALID_TARGET;
  const char *root = argv[1], *source = argv[2], *target = argv[3];
  char from[2048], to[2048], target_copy[1024];
  if (snprintf(from, sizeof from, "%s/%s", root, source) >= (int)sizeof from ||
      snprintf(to, sizeof to, "%s/%s", root, target) >= (int)sizeof to) return INVALID_TARGET;
  struct statfs fs;
  if (fstatfs(ROOT_FD, &fs) < 0 || !supported_volume(&fs, fpathconf(ROOT_FD, _PC_CASE_SENSITIVE))) return UNSUPPORTED;
  int result = restrict_writes(root, from, to);
  if (result != OK) return result;

  struct stat opened, current, root_info;
  char expected[256];
  if (!matches_path(ROOT_FD, root) || !matches_path(SOURCE_FD, from) ||
      fstat(ROOT_FD, &root_info) < 0 || fstat(SOURCE_FD, &opened) < 0 ||
      !S_ISREG(opened.st_mode) || !format_fingerprint(&opened, expected) ||
      strcmp(expected, argv[4])) return SOURCE_CHANGED;
  if (opened.st_dev != root_info.st_dev) return CROSS_VOLUME;
  memcpy(target_copy, target, strlen(target) + 1);
  result = ensure_parent(target_copy, root_info.st_dev);
  if (result != OK) return result;

  const int pinned = openat(ROOT_FD, source, O_RDONLY | O_NONBLOCK | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_CLOEXEC);
  if (pinned < 0) return error_status(errno);
  const bool unchanged = fstat(pinned, &current) == 0 && S_ISREG(current.st_mode) &&
    format_fingerprint(&current, expected) && !strcmp(expected, argv[4]) &&
    matches_path(ROOT_FD, root) && matches_path(pinned, from);
  close(pinned);
  if (!unchanged) return SOURCE_CHANGED;

  const unsigned int flags = RENAME_EXCL | RENAME_NOFOLLOW_ANY | RENAME_RESOLVE_BENEATH;
  if (renameatx_np(ROOT_FD, source, ROOT_FD, target, flags) < 0) return error_status(errno);
  const int committed = openat(ROOT_FD, target, O_RDONLY | O_NONBLOCK | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_CLOEXEC);
  if (committed < 0) return UNCERTAIN;
  const bool confirmed = fstat(committed, &current) == 0 && S_ISREG(current.st_mode) &&
    current.st_dev == opened.st_dev && current.st_ino == opened.st_ino &&
    current.st_size == opened.st_size && current.st_mtimespec.tv_sec == opened.st_mtimespec.tv_sec &&
    current.st_mtimespec.tv_nsec == opened.st_mtimespec.tv_nsec &&
    matches_path(ROOT_FD, root) && matches_path(committed, to);
  close(committed);
  if (!confirmed) return UNCERTAIN;
  if (fstatat(ROOT_FD, source, &current, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) return UNCERTAIN;
  return OK;
}
