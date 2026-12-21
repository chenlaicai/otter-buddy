#include <node_api.h>
#include <sys/socket.h>
#include <unistd.h>

static napi_value peer_uid(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    int32_t fd;
    struct sockaddr_storage addr;
    socklen_t len = sizeof(addr);
    uid_t uid;
    gid_t gid;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, arg, &fd) != napi_ok ||
        getsockname(fd, (struct sockaddr *)&addr, &len) != 0 || addr.ss_family != AF_UNIX ||
        getpeereid(fd, &uid, &gid) != 0) {
        napi_get_undefined(env, &result);
        return result;
    }
    napi_create_uint32(env, uid, &result);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value fn;
    napi_create_function(env, "peerUid", NAPI_AUTO_LENGTH, peer_uid, NULL, &fn);
    napi_set_named_property(env, exports, "peerUid", fn);
    return exports;
}
