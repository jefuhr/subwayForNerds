import Foundation
import Testing
@testable import TransitCore

/// Station search over the real served catalog: every station is found by its plain name.
struct StationSearchTests {
	private func catalog() throws -> [Station] {
		let file = try #require(Bundle.module.url(forResource: "catalog", withExtension: "json", subdirectory: "Fixtures"))
		return try JSONDecoder().decode([Station].self, from: Data(contentsOf: file))
			.compactMap { LineVisibility.station($0, hiddenRoutes: []) }
	}

	private func search(_ stations: [Station], _ query: String) -> [String] {
		stations.filter { Display.stationMatches($0, query: query) }.map(\.id)
	}

	/// Drops a trailing system suffix such as " (PATH)" or " (HBLR)".
	private func plainName(_ name: String) -> String {
		name.replacingOccurrences(of: #"\s*\([^)]*\)$"#, with: "", options: .regularExpression)
	}

	@Test func newportFindsBothPathAndLightRailStations() throws {
		let stations = try catalog()
		#expect(stations.first { $0.id == "path-new" }?.name == "Newport (PATH)")
		for query in ["Newport", "newport", "NEWPORT", " Newport ", "Newp", "Newport PATH", "Newport (PATH)"] {
			#expect(search(stations, query).contains("path-new"), "\(query)")
		}
		#expect(Set(search(stations, "Newport")) == ["path-new", "njt-lr-30830"])
		#expect(search(stations, "Newport HBLR") == ["njt-lr-30830"])
	}

	@Test func everyPathStationIsFoundByItsPlainName() throws {
		let path = try catalog().filter { $0.id.hasPrefix("path-") }
		#expect(path.count == 13)
		let stations = try catalog()
		for station in path {
			let name = plainName(station.name)
			#expect(name != station.name)
			#expect(search(stations, name).contains(station.id), "\(name)")
		}
	}

	@Test func everyStationIsFoundByEachOfItsNames() throws {
		let stations = try catalog()
		for station in stations {
			for name in plainName(station.name).components(separatedBy: " / ") {
				#expect(search(stations, name).contains(station.id), "\(station.id) \(name)")
			}
		}
	}
}
