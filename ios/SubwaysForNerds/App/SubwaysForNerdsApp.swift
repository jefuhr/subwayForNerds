import SwiftUI

@main @MainActor
struct SubwaysForNerdsApp: App {
	/// Receives background URL session events for fleet downloads.
	@UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
	@State private var app = AppModel()
	@State private var account = AccountModel()
	@State private var trackMap = TrackMapStore()
	var body: some Scene {
		WindowGroup { AppRootView().environment(app).environment(account).environment(trackMap).tint(app.theme.accent).preferredColorScheme(app.theme.dark ? .dark : .light) }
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
		.onOpenURL { url in
			if url.isFileURL { app.previewSettingsFile(url) }
			else if !account.handle(url) { app.openWidgetURL(url) }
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
