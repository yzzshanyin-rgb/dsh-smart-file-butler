#define _GNU_SOURCE
#include <node_api.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <unistd.h>

static napi_value fail(napi_env env, int error) {
  const char *code = "EIO";
  switch (error) {
    case ENOENT: code = "ENOENT"; break;
    case EACCES: case EPERM: code = "EACCES"; break;
    case ELOOP: code = "ELOOP"; break;
    case ENOTDIR: code = "ENOTDIR"; break;
    case ENAMETOOLONG: code = "ENAMETOOLONG"; break;
    case EINVAL: code = "EINVAL"; break;
    case EEXIST: code = "EEXIST"; break;
    case EXDEV: code = "EXDEV"; break;
  }
  napi_throw_error(env, code, code);
  return NULL;
}

static int component(napi_env env, napi_value value, char *buffer, size_t capacity) {
  size_t length;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok ||
      length == 0 || length >= capacity) return 0;
  if (napi_get_value_string_utf8(env, value, buffer, capacity, &length) != napi_ok) return 0;
  return strlen(buffer) == length && !strchr(buffer, '/') &&
         strcmp(buffer, ".") && strcmp(buffer, "..");
}

static napi_value open_child(napi_env env, napi_callback_info info) {
  napi_value args[3], result;
  size_t count = 3;
  int32_t parent;
  bool directory;
  char name[4096];
  napi_get_cb_info(env, info, &count, args, NULL, NULL);
  if (count != 3 || napi_get_value_int32(env, args[0], &parent) != napi_ok ||
      !component(env, args[1], name, sizeof name) ||
      napi_get_value_bool(env, args[2], &directory) != napi_ok) return fail(env, EINVAL);
  int flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
  if (directory) flags |= O_DIRECTORY;
  struct stat expected;
  if (fstatat(parent, name, &expected, AT_SYMLINK_NOFOLLOW) < 0) return fail(env, errno);
  if (S_ISLNK(expected.st_mode)) return fail(env, ELOOP);
  if (directory ? !S_ISDIR(expected.st_mode) : !S_ISREG(expected.st_mode)) return fail(env, EINVAL);
  int fd = openat(parent, name, flags);
  if (fd < 0) return fail(env, errno);
  struct stat st;
  if (fstat(fd, &st) < 0) {
    int error = errno;
    close(fd);
    return fail(env, error);
  }
  if (st.st_dev != expected.st_dev || st.st_ino != expected.st_ino ||
      (directory ? !S_ISDIR(st.st_mode) : !S_ISREG(st.st_mode))) {
    close(fd);
    return fail(env, EINVAL);
  }
  napi_create_int32(env, fd, &result);
  return result;
}

static napi_value descriptor_path(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t count = 1;
  int32_t fd;
  char path[4096];
  napi_get_cb_info(env, info, &count, &arg, NULL, NULL);
  if (count != 1 || napi_get_value_int32(env, arg, &fd) != napi_ok) return fail(env, EINVAL);
#ifdef __APPLE__
  if (fcntl(fd, F_GETPATH, path) < 0) return fail(env, errno);
#else
  char link_name[64];
  snprintf(link_name, sizeof link_name, "/proc/self/fd/%d", fd);
  ssize_t length = readlink(link_name, path, sizeof path - 1);
  if (length < 0) return fail(env, errno);
  if (length == (ssize_t)(sizeof path - 1)) return fail(env, ENAMETOOLONG);
  path[length] = '\0';
#endif
  napi_create_string_utf8(env, path, NAPI_AUTO_LENGTH, &result);
  return result;
}

static napi_value writable_parent(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t count = 1;
  int32_t fd;
  napi_get_cb_info(env, info, &count, &arg, NULL, NULL);
  if (count != 1 || napi_get_value_int32(env, arg, &fd) != napi_ok) return fail(env, EINVAL);
  napi_get_boolean(env, faccessat(fd, ".", W_OK | X_OK, AT_EACCESS) == 0, &result);
  return result;
}

static napi_value case_sensitive(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t count = 1;
  int32_t fd;
  napi_get_cb_info(env, info, &count, &arg, NULL, NULL);
  if (count != 1 || napi_get_value_int32(env, arg, &fd) != napi_ok) return fail(env, EINVAL);
#ifdef __APPLE__
  napi_get_boolean(env, fpathconf(fd, _PC_CASE_SENSITIVE) > 0, &result);
#else
  napi_get_boolean(env, true, &result);
#endif
  return result;
}

static napi_value mount_id(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t count = 1;
  int32_t fd;
  napi_get_cb_info(env, info, &count, &arg, NULL, NULL);
  if (count != 1 || napi_get_value_int32(env, arg, &fd) != napi_ok) return fail(env, EINVAL);
  uint64_t id;
#ifdef __linux__
  struct statx st;
  if (statx(fd, "", AT_EMPTY_PATH, STATX_MNT_ID, &st) < 0) return fail(env, errno);
  if (!(st.stx_mask & STATX_MNT_ID)) return fail(env, ENOTSUP);
  id = st.stx_mnt_id;
#else
  struct stat st;
  if (fstat(fd, &st) < 0) return fail(env, errno);
  id = (uint64_t)st.st_dev;
#endif
  napi_create_bigint_uint64(env, id, &result);
  return result;
}

static napi_value list_children(napi_env env, napi_callback_info info) {
  napi_value args[2], result, name, truncated;
  size_t count = 2;
  uint32_t limit;
  int32_t fd;
  napi_get_cb_info(env, info, &count, args, NULL, NULL);
  if (count != 2 || napi_get_value_int32(env, args[0], &fd) != napi_ok ||
      napi_get_value_uint32(env, args[1], &limit) != napi_ok) return fail(env, EINVAL);
  int copy = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (copy < 0) return fail(env, errno);
  DIR *dir = fdopendir(copy);
  if (!dir) {
    int error = errno;
    close(copy);
    return fail(env, error);
  }
  napi_create_array(env, &result);
  uint32_t index = 0;
  int error = 0;
  bool reached_limit = false;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(dir);
    if (!entry) {
      error = errno;
      break;
    }
    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
    if (index == limit) {
      reached_limit = true;
      break;
    }
    const char *kind = "other";
    if (entry->d_type == DT_DIR) kind = "directory";
    if (entry->d_type == DT_REG) kind = "file";
    if (entry->d_type == DT_UNKNOWN) {
      struct stat st;
      if (fstatat(dirfd(dir), entry->d_name, &st, AT_SYMLINK_NOFOLLOW) < 0) kind = "error";
      else if (S_ISDIR(st.st_mode)) kind = "directory";
      else if (S_ISREG(st.st_mode)) kind = "file";
    }
    napi_value pair, type;
    napi_create_array_with_length(env, 2, &pair);
    napi_create_string_utf8(env, entry->d_name, NAPI_AUTO_LENGTH, &name);
    char roundtrip[4096];
    size_t length;
    napi_get_value_string_utf8(env, name, roundtrip, sizeof roundtrip, &length);
    if (strcmp(roundtrip, entry->d_name)) kind = "error";
    napi_create_string_utf8(env, kind, NAPI_AUTO_LENGTH, &type);
    napi_set_element(env, pair, 0, name);
    napi_set_element(env, pair, 1, type);
    napi_set_element(env, result, index++, pair);
  }
  closedir(dir);
  if (error) return fail(env, error);
  napi_get_boolean(env, reached_limit, &truncated);
  napi_set_named_property(env, result, "truncated", truncated);
  return result;
}

static napi_value try_lock(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t count = 2;
  int32_t fd;
  bool shared;
  napi_get_cb_info(env, info, &count, args, NULL, NULL);
  if (count != 2 || napi_get_value_int32(env, args[0], &fd) != napi_ok ||
      napi_get_value_bool(env, args[1], &shared) != napi_ok) return fail(env, EINVAL);
  const int locked = flock(fd, (shared ? LOCK_SH : LOCK_EX) | LOCK_NB);
  if (locked < 0 && errno != EWOULDBLOCK && errno != EAGAIN) return fail(env, errno);
  napi_get_boolean(env, locked == 0, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    { "openChild", NULL, open_child, NULL, NULL, NULL, napi_default, NULL },
    { "descriptorPath", NULL, descriptor_path, NULL, NULL, NULL, napi_default, NULL },
    { "tryLock", NULL, try_lock, NULL, NULL, NULL, napi_default, NULL },
    { "writableParent", NULL, writable_parent, NULL, NULL, NULL, napi_default, NULL },
    { "caseSensitive", NULL, case_sensitive, NULL, NULL, NULL, napi_default, NULL },
    { "mountId", NULL, mount_id, NULL, NULL, NULL, napi_default, NULL },
    { "listChildren", NULL, list_children, NULL, NULL, NULL, napi_default, NULL }
  };
  napi_define_properties(env, exports, sizeof methods / sizeof *methods, methods);
  return exports;
}
