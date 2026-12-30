using System;
using System.Text;
using System.IO;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Threading.Tasks;
using DeskDuoTray;

internal class BridgeStorageTests
{
    static int checks;
    static void Check(bool pass, string what) {
        if(!pass) throw new Exception(what);
        checks++;
    }
    static void Reject(Action action, string why) {
        try { action(); }
        catch (Exception) { checks++; return; }
        throw new Exception(why);
    }

    static string Event(string dir,int days) {
        var name = DateTime.UtcNow.AddDays(-days).ToString("yyyyMMdd_HHmmss.fff") + "_" + Guid.NewGuid().ToString("D") + ".json";
        var file = Path.Combine(dir,name);
        File.WriteAllText(file,"{}");
        File.SetLastWriteTimeUtc(file,DateTime.UtcNow.AddDays(-days));
        return file;
    }
    static int Main() {
        try { return Run(); }
        catch(Exception ex) { Console.Error.WriteLine("Check {0} failed: {1} {2}", checks+1, ex.GetType().Name, ex.Message); Console.Error.WriteLine(ex.StackTrace); return 1; }
    }
    static int Run() {
        var root = Path.Combine(Path.GetTempPath(),"AgentRelayStorage-"+Guid.NewGuid().ToString("N"));
        var cfg=Path.Combine(root,"state");
        var side=Path.Combine(root,"sidecar_data");
        var guid=Guid.NewGuid();
        var id="deskduo-bridge-"+guid.ToString("N");
        var entry=Path.Combine(side,id,"events");
        var settings=Path.Combine(cfg,"event-storage.json");
        var json=new JavaScriptSerializer();
        Directory.CreateDirectory(entry);Directory.CreateDirectory(cfg);
        File.WriteAllText(Path.Combine(cfg,"registration.json"),json.Serialize(new{installationId=guid,sidecar=id}));
        File.WriteAllText(Path.Combine(cfg,"config.json"),json.Serialize(new{installationId=guid}));
        var store=new BridgeEventStorage(cfg,side);
        var keep=Event(entry,50);
        Check(store.Status().Days==0 && store.Status().Source==entry,"default");
        store.Maintain();
        Check(File.Exists(keep) && !File.Exists(settings),"no auto removal by default");
        var fresh=Event(entry,0);
        var other=Path.Combine(entry,"other.json");File.WriteAllText(other,"kept");File.SetLastWriteTimeUtc(other,DateTime.UtcNow.AddDays(-75));
        var sub=Directory.CreateDirectory(Path.Combine(entry,"more")).FullName;
        var nested=Event(sub,600);
        var sample=store.Inspect(7,null);
        Check(sample.Count==2 && sample.Expiring==1 && sample.ExpiringBytes==2 && File.Exists(keep),"non-destructive estimate");
        Reject(()=>store.Inspect(-1,null),"negative");
        Reject(()=>store.Inspect(2,null),"non-allowlisted retention");
        Reject(()=>store.Inspect(1,sub),"arbitrary folder");
        Reject(()=>store.PickDestination(entry),"root nested");
        store.Apply(sample);
        Check(File.Exists(fresh)&&!File.Exists(keep)&&File.Exists(other)&&File.Exists(nested),"only old events");
        var restart=new BridgeEventStorage(cfg,side);
        Check(restart.Status().Days==7,"retention persists");
        var old=Event(entry,90);
        store.Maintain();
        Check(File.Exists(old),"limit periodic scans");
        var oldPolicy=json.Deserialize<BridgeEventStorage.Policy>(File.ReadAllText(settings));
        oldPolicy.CheckedUtc=0;File.WriteAllText(settings,json.Serialize(oldPolicy));
        restart.Maintain();
        Check(!File.Exists(old)&&File.Exists(fresh),"maintenance");
        var forever=Event(entry,200);
        restart.Apply(restart.Inspect(0,null));
        restart.Maintain();
        Check(File.Exists(forever)&&restart.Status().Days==0,"return to keep all");

        var folder=Directory.CreateDirectory(Path.Combine(root,"测试 有空格")).FullName;
        var dest=store.PickDestination(folder);
        var move=store.Inspect(0,dest);
        Check(move.Moving && !Directory.Exists(dest),"no changes on inspect");
        store.Apply(move);
        var live=restart.Status();
        Check(live.Source==dest && live.Redirected && live.Previous!=null,"switch normal dir to junction");
        Check(File.Exists(Path.Combine(live.Previous,Path.GetFileName(forever))),"old retained in previous folder");
        var newFile=Event(entry,16);
        var saved=Path.Combine(dest,Path.GetFileName(newFile));
        Check(File.Exists(saved),"host now writes to destination");
        var next=store.PickDestination(Directory.CreateDirectory(Path.Combine(root,"Next")).FullName);
        store.Apply(store.Inspect(1,next));
        Check(File.Exists(saved)&&restart.Status().Source==next&&restart.Status().Previous==dest,"swap two junctions");
        var unrelated=Path.Combine(root,"Other");
        Directory.CreateDirectory(unrelated);
        var bad=store.PickDestination(unrelated);
        Directory.CreateDirectory(bad);
        Event(bad,50);
        Reject(()=>store.Inspect(7,bad),"do not reuse unrelated nonempty folder");
        var plan=store.Inspect(0,dest);
        Check(plan.Expiring==0 && plan.Count==1,"can switch back");
        store.Apply(plan);
        Check(File.Exists(saved)&&store.Status().Days==0,"back without deletion");
        var never=Event(entry,99);
        var stale=store.Inspect(7,null);
        File.WriteAllText(Path.Combine(cfg,"config.json"),json.Serialize(new{installationId=Guid.NewGuid()}));
        Reject(()=>store.Apply(stale),"reject changed installation");
        Check(File.Exists(never),"no accidental cross-install cleanup");
        var session = new EventStorageSession(true);
        var payload = new Dictionary<string,object>();
        var simulated = session.Execute(null,"eventStorage.status",payload).Result;
        Check(json.Serialize(simulated).Contains("\"sample\":true"),"sandbox UI isolated");
        payload["days"]=3; payload["picked"]=false; payload["path"]=root;
        Reject(()=>session.Execute(null,"eventStorage.save",payload).GetAwaiter().GetResult(),"no freeform path");
        payload.Remove("path");
        session.Execute(null,"eventStorage.save",payload).Wait();
        Check(json.Serialize(session.Execute(null,"eventStorage.status",new Dictionary<string,object>()).Result).Contains("\"days\":3"),"sample preference is scoped");
        Check(File.Exists(saved)&&File.Exists(never),"sample leaves files untouched");
        Console.WriteLine("PASS "+checks+" event storage checks.");
        Directory.Delete(entry,false);
        return 0;
    }
}
