// Test-only local AppKit events. No system input, global event tap or accessibility permission.
#import <AppKit/AppKit.h>
#include <node_api.h>

static napi_value click(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t count = 2;
    napi_value argv[2], result;
    double x, y;
    NSWindow *window = NSApp.keyWindow;
    if (![NSThread isMainThread] || !window || !window.visible ||
        napi_get_cb_info(env, info, &count, argv, NULL, NULL) != napi_ok || count != 2 ||
        napi_get_value_double(env, argv[0], &x) != napi_ok ||
        napi_get_value_double(env, argv[1], &y) != napi_ok) {
      napi_throw_error(env, NULL, "Expected the active test window and two coordinates.");
      return NULL;
    }
    NSView *view = window.contentView;
    NSPoint p = NSMakePoint(x, view.isFlipped ? y : NSHeight(view.bounds)-y);
    if (!NSPointInRect(p, view.bounds)) {
      napi_throw_error(env, NULL, "Point must be inside the test window.");
      return NULL;
    }
    NSPoint local = [view convertPoint:p toView:nil];
    NSEventType sequence[] = {NSEventTypeMouseMoved, NSEventTypeLeftMouseDown, NSEventTypeLeftMouseUp};
    for (int i=0; i<3; ++i) {
      NSEvent *event = [NSEvent mouseEventWithType:sequence[i]
                    location:local modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
                    windowNumber:window.windowNumber context:nil eventNumber:i+1
                    clickCount:i==0?0:1 pressure:i==1?1.0f:0.0f];
      [NSApp postEvent:event atStart:NO];
    }
    napi_get_undefined(env,&result);
    return result;
  }
}
NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env,"click",NAPI_AUTO_LENGTH,click,NULL,&fn);
  return fn;
}
