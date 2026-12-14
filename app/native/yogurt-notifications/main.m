#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  napi_async_work work;
  napi_deferred result;
  bool request;
  int authorization, alerts, style;
  char *error;
} Query;

// This is loaded into Electron's main process, so macOS sees Yogurt's actual bundle and signer.
static void Read(napi_env env, void *data) {
  Query *query = data;
  @autoreleasepool {
    @try {
      UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
      dispatch_semaphore_t done = dispatch_semaphore_create(0);
      __block UNNotificationSettings *settings = nil;
      __block NSError *failure = nil;
      void (^readSettings)(void) = ^{
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *value) {
          settings = value;
          dispatch_semaphore_signal(done);
        }];
      };
      if (query->request) {
        [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge)
                             completionHandler:^(BOOL granted, NSError *error) {
          if (error) { failure = error; dispatch_semaphore_signal(done); }
          else readSettings();
        }];
      } else readSettings();
      // The work runs off the JS thread. A late native callback owns its captured values after a timeout.
      if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (query->request ? 120 : 5) * NSEC_PER_SEC)) != 0) {
        query->error = strdup("Notification authorization query timed out");
      } else if (failure) query->error = strdup([NSString stringWithFormat:@"%@ code=%ld %@", failure.domain, (long)failure.code, failure.localizedDescription].UTF8String);
      else {
        query->authorization = (int)settings.authorizationStatus;
        query->alerts = (int)settings.alertSetting;
        query->style = (int)settings.alertStyle;
      }
    } @catch (NSException *exception) {
      query->error = strdup([NSString stringWithFormat:@"%@ %@", exception.name, exception.reason ?: @"Notification authorization query failed"].UTF8String);
    }
  }
}

static void Complete(napi_env env, napi_status status, void *data) {
  Query *query = data;
  napi_value value, field;
  if (status != napi_ok || query->error) {
    napi_create_string_utf8(env, query->error ?: "Notification query cancelled", NAPI_AUTO_LENGTH, &field);
    napi_create_error(env, NULL, field, &value);
    napi_reject_deferred(env, query->result, value);
  } else {
    napi_create_object(env, &value);
    napi_create_int32(env, query->authorization, &field); napi_set_named_property(env, value, "authorization", field);
    napi_create_int32(env, query->alerts, &field); napi_set_named_property(env, value, "alerts", field);
    napi_create_int32(env, query->style, &field); napi_set_named_property(env, value, "style", field);
    napi_resolve_deferred(env, query->result, value);
  }
  napi_delete_async_work(env, query->work);
  free(query->error); free(query);
}

static napi_value Settings(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value arg, promise, name;
  bool request = false;
  if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) != napi_ok || count != 1 || napi_get_value_bool(env, arg, &request) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected a permission request boolean"); return NULL;
  }
  Query *query = calloc(1, sizeof(Query));
  if (!query) { napi_throw_error(env, NULL, "Could not allocate notification query"); return NULL; }
  query->request = request;
  napi_status status = napi_create_promise(env, &query->result, &promise);
  if (status == napi_ok) status = napi_create_string_utf8(env, "Yogurt notification settings", NAPI_AUTO_LENGTH, &name);
  if (status == napi_ok) status = napi_create_async_work(env, NULL, name, Read, Complete, query, &query->work);
  if (status == napi_ok) status = napi_queue_async_work(env, query->work);
  if (status != napi_ok) {
    if (query->work) napi_delete_async_work(env, query->work);
    free(query); napi_throw_error(env, NULL, "Could not start notification query"); return NULL;
  }
  return promise;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "settings", NAPI_AUTO_LENGTH, Settings, NULL, &fn) != napi_ok || napi_set_named_property(env, exports, "settings", fn) != napi_ok) return NULL;
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
