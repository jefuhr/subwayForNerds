import UIKit

/// Receives the system's wake-ups for the fleet download's background session, including
/// relaunching the app after it was suspended or terminated while the archive transferred.
final class AppDelegate: NSObject, UIApplicationDelegate {
	func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
		FleetBackground.shared.handleEvents(forSession: identifier, completion: completionHandler)
	}
}
