import 'package:flutter_test/flutter_test.dart';
import '../lib/bridge/workbench_bridge.dart';
import '../lib/models/workbench_models.dart';
import '../lib/state/workbench_controller.dart';

class TestPlatform implements WorkbenchBridge {
 String version='v1';
 int details=0;
 bool removed=false;
 Map<String,dynamic> row()=>{'agent':'codex','id':'id1','identityKey':'codex||id1','title':'测试','state':'running','group':'running','runId':version,'updatedAt':version=='v1'?'2026-01-01T01:01:00Z':'2026-01-01T01:03:00Z','summary':version};
 @override Future<WorkbenchSnapshot> getSnapshot({bool fresh=false}) async=>WorkbenchSnapshot.fromJson({'ok':true,'gateway':{'online':true},'tasks':removed?[]:[row()]});
 @override Future<WorkbenchTaskDetail> getTaskDetail({required WorkbenchAgent agent,required String id,String? scope}) async{
    details++;
    return WorkbenchTaskDetail.fromJson({...row(),'ok':true,'messages':[{'id':'msg','role':'assistant','text':version}]});
 }
 @override String readLocalSetting(String key)=>'';
 @override void setStreamActive(bool active){}
 @override void dispose(){}
 @override dynamic noSuchMethod(Invocation invocation)=>super.noSuchMethod(invocation);
}
void main(){
 test('visible selection follows new run and does not refresh on unchanged snapshots',()async{
  final host=TestPlatform();
  final vm=WorkbenchController(bridge:host,autoStart:false);
  try{
   await vm.refreshSnapshot();await vm.selectTask(vm.snapshot!.tasks.first);
   expect(vm.taskDetail!.messages.last.text,'v1');
   await vm.refreshSnapshot();expect(host.details,1);
   host.version='v2';
   await vm.refreshSnapshot(fresh:false);await Future.delayed(const Duration(milliseconds:600));
   expect(vm.selectedTask!.summary,'v2');
   expect(vm.taskDetail!.messages.last.text,'v2',reason:'list advanced, visible detail should advance too');
   expect(host.details,2);
  } finally {vm.dispose();}
 });
 test('if selected thread disappears from a complete snapshot no old detail remains',()async{
  final host=TestPlatform();
  final vm=WorkbenchController(bridge:host,autoStart:false);
  try{
   await vm.refreshSnapshot();await vm.selectTask(vm.snapshot!.tasks.first);
   host.removed=true;
   await vm.refreshSnapshot();
   expect(vm.selectedTask,isNull);
   expect(vm.taskDetail,isNull, reason:'no hidden stale detail after removal');
  } finally {vm.dispose();}
 });
}
