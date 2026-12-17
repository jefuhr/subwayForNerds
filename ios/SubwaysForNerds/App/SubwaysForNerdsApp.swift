import SwiftUI
import UIKit

@main @MainActor
struct SubwaysForNerdsApp: App {
	@UIApplicationDelegateAdaptor(LegacyFleetSession.self) private var legacyFleetSession
	@Environment(\.scenePhase) private var phase
	@State private var models: (app: AppModel, account: AccountModel, trackMap: TrackMapStore)?
	@State private var pendingURLs: [URL] = []

	var body: some Scene {
		WindowGroup {
			Group {
				if let models {
					AppRootView().environment(models.app).environment(models.account).environment(models.trackMap)
						.tint(models.app.theme.accent).preferredColorScheme(models.app.theme.dark ? .dark : .light)
				} else {
					ProgressView("Waiting for saved data…")
				}
			}
			.onChange(of: phase, initial: true) { _, _ in startWhenReady() }
			.onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
				startWhenReady()
			}
			.onOpenURL { url in
				if let models { open(url, app: models.app, account: models.account) }
				else { pendingURLs.append(url) }
			}
		}
	}

	private func startWhenReady() {
		guard models == nil, phase == .active,
			  let app = AppModel.start(protectedDataAvailable: UIApplication.shared.isProtectedDataAvailable) else { return }
		let account = AccountModel()
		models = (app, account, TrackMapStore())
		for url in pendingURLs { open(url, app: app, account: account) }
		pendingURLs.removeAll()
	}

	private func open(_ url: URL, app: AppModel, account: AccountModel) {
		if url.isFileURL { app.previewSettingsFile(url) }
		else if !account.handle(url) { app.openWidgetURL(url) }
	}
}

/// The track map is a delayed feature; SFN_TRACK_MAP_ENABLED in ios/Config/App.xcconfig shows its tab.
enum TrackMapFeature {
	static let enabled = Bundle.main.object(forInfoDictionaryKey: "SFNTrackMapEnabled") as? String == "YES"
}

struct AppRootView: View {
	@Environment(AppModel.self) private var app
	@Environment(\.scenePhase) private var phase
	@Environment(AccountModel.self) private var account

	var body: some View {
		@Bindable var app = app
		TabView(selection: $app.selectedTab) {
			Tab("Board", systemImage: "tram.fill", value: 0) { BoardSplitView().id(app.boardStackID) }
			// Tags are stable integers; the map sits between Board and Fleet but takes the next free tag.
			#if DEBUG
			if TrackMapFeature.enabled { Tab("Map", systemImage: "map", value: 3) { TrackMapScreen() } }
			#endif
			Tab("Fleet", systemImage: "train.side.front.car", value: 1) { FleetSplitView() }
			Tab("Settings", systemImage: "gearshape", value: 2) {
				NavigationStack(path: $app.settingsPath) {
					SettingsView()
						.navigationDestination(for: SettingsDestination.self) { destination in
							switch destination {
							case .systemStatus: SystemStatusView()
							}
						}
				}
			}
		}
		.sheet(item: $app.pendingSettingsImport) { file in SettingsImportPreview(file: file) }
		.onChange(of: app.connected) { _, connected in
			if connected { Task { await account.reconnect() } }
		}
		.onChange(of: phase) { _, phase in
			if phase != .active { app.suspend(background: phase == .background) }
		}
		.task(id: phase) {
			guard phase == .active, !Task.isCancelled else { return }
			await account.run(app: app)
		}
		.task(id: phase) {
			guard phase == .active, !Task.isCancelled else { return }
			await app.runWhileActive()
		}
	}
}
