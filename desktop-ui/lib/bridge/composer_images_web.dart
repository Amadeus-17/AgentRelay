import 'dart:convert';
import 'dart:js_interop';

@JS('arComposerImages.bind')
external void _bind(JSFunction cb);
@JS('arComposerImages.unbind')
external void _unbind(JSFunction cb);
@JS('arComposerImages.sync')
external void _sync(JSFunction cb, int count, int bytes);
@JS('arComposerImages.choose')
external void _choose();

class ComposerImageInput {
  late final JSFunction _callback;
  ComposerImageInput(void Function(Map<String, dynamic>) receive) {
    _callback = ((JSString raw) {
      receive(jsonDecode(raw.toDart) as Map<String, dynamic>);
    }).toJS;
    _bind(_callback);
  }
  void sync(int count, int bytes) => _sync(_callback, count, bytes);
  void choose() => _choose();
  void dispose() => _unbind(_callback);
}
