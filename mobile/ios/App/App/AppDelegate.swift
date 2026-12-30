import BackgroundTasks
import Capacitor
import UIKit
import UserNotifications

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    private var backgroundGraceTask: UIBackgroundTaskIdentifier = .invalid

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = BackgroundNotificationsManager.shared

        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: BackgroundNotificationsManager.refreshTaskIdentifier,
            using: nil
        ) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self.handleBackgroundAppRefresh(refreshTask)
        }

        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        GatewayConnectionEngine.shared.onAppDidEnterBackground()

        if BackgroundNotificationsManager.shared.isBackgroundNotificationsEnabled {
            beginBackgroundGraceTask(application)
        }
        BackgroundNotificationsManager.shared.scheduleBackgroundRefreshIfEnabled()
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        endBackgroundGraceTask()
        GatewayConnectionEngine.shared.onAppDidBecomeActive()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        endBackgroundGraceTask()
    }

    func application(
        _ app: UIApplication,
        open url: URL,
        options: [UIApplication.OpenURLOptionsKey: Any] = [:]
    ) -> Bool {
        ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(
        _ application: UIApplication,
        continue userActivity: NSUserActivity,
        restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void
    ) -> Bool {
        ApplicationDelegateProxy.shared.application(
            application,
            continue: userActivity,
            restorationHandler: restorationHandler
        )
    }

    // MARK: - Background Tasks

    private func beginBackgroundGraceTask(_ application: UIApplication) {
        endBackgroundGraceTask()
        backgroundGraceTask = application.beginBackgroundTask(withName: "AgentRelayBackgroundGrace") { [weak self] in
            self?.endBackgroundGraceTask()
        }
    }

    private func endBackgroundGraceTask() {
        let taskId = backgroundGraceTask
        guard taskId != .invalid else { return }
        backgroundGraceTask = .invalid
        UIApplication.shared.endBackgroundTask(taskId)
    }

    private func handleBackgroundAppRefresh(_ task: BGAppRefreshTask) {
        BackgroundNotificationsManager.shared.scheduleBackgroundRefreshIfEnabled()

        let completionLock = NSLock()
        var completed = false
        let finish: (Bool) -> Void = { success in
            completionLock.lock()
            let shouldComplete = !completed
            completed = true
            completionLock.unlock()
            if shouldComplete {
                task.setTaskCompleted(success: success)
            }
        }

        task.expirationHandler = {
            finish(false)
        }

        BackgroundNotificationsManager.shared.performBackgroundRefresh { success in
            finish(success)
        }
    }
}
