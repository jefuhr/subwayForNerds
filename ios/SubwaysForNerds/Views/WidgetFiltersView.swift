import SwiftUI
import TransitCore

struct WidgetFiltersView: View {
	@Environment(AppModel.self) private var app
	let station: Station
	private var preference: StationPreference { app.widgetPreferences.stations[station.id] ?? StationPreference(view: .direction) }
	var body: some View {
		List {
			Section {
				Button { app.clearWidgetRoutes(stationID: station.id) } label: {
					HStack { Text("All lines"); Spacer(); if preference.routes.isEmpty { Image(systemName: "checkmark") } }
				}.accessibilityIdentifier("widgetAllLines")
				ForEach(LineVisibility.routes(Array(Set(station.routes.map(Display.displayRoute))).sorted(), hiddenRoutes: app.hiddenRoutes), id: \.self) { route in
					let name = Display.regionalRoute(route)?.name ?? "Line \(route)"
					Toggle(isOn: Binding(get: { preference.routes.contains(route) }, set: { app.setWidgetRoute(route, enabled: $0, stationID: station.id) })) {
						HStack { RouteBullet(route: route, small: true).accessibilityHidden(true); Text(name) }
					}
					// The switch would otherwise combine the bullet's name with the text beside it.
					.accessibilityLabel(name)
					.accessibilityIdentifier("widgetRoute_\(route)")
				}
			} header: { ListHeader("Widget lines") }
			Section {
				Picker("Grouping", selection: Binding(get: { preference.view }, set: { app.setWidgetView($0, stationID: station.id) })) {
					ForEach(BoardSortOrder.allCases) { Text($0.title).tag($0) }
				}.accessibilityIdentifier("widgetGrouping")
			}
			AppFooterSection()
		}.themedList().navigationTitle(station.name).navigationBarTitleDisplayMode(.inline)
	}
}
