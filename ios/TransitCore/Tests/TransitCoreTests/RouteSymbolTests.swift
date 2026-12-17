import Testing
@testable import TransitCore

/// The drawn bullets must match the MTA's route symbols (issue #38): express
/// routes are diamonds labeled without the X, and only N/Q/R/W take black letters.
struct RouteSymbolTests {
	@Test func expressRoutesAreDiamondsLabeledWithoutTheX() {
		for (route, label) in [("6X", "6"), ("7X", "7"), ("FX", "F")] {
			let symbol = Display.routeSymbol(route)
			#expect(symbol?.label == label)
			#expect(symbol?.express == true)
			#expect(symbol?.accessibilityName == "Line \(label) express")
		}
	}

	@Test func localRoutesAreCirclesWithTheirDisplayName() {
		#expect(Display.routeSymbol("6") == RouteSymbol(label: "6", express: false, darkInk: false))
		#expect(Display.routeSymbol("GS")?.label == "S")
		#expect(Display.routeSymbol("SI")?.label == "SIR")
		#expect(Display.routeSymbol("A")?.accessibilityName == "Line A")
	}

	@Test func onlyTheBroadwayLinesUseBlackLetters() {
		let dark = ["1", "2", "3", "4", "5", "6", "6X", "7", "7X", "A", "C", "E", "B", "D", "F", "FX", "M", "G", "J", "Z", "L", "N", "Q", "R", "W", "GS", "FS", "H", "SI"].filter { Display.routeSymbol($0)?.darkInk == true }
		#expect(dark == ["N", "Q", "R", "W"])
		#expect(TrackMapRoutes.darkInk("Q"))
		#expect(!TrackMapRoutes.darkInk("F"))
		#expect(!TrackMapRoutes.darkInk("G"))
	}

	@Test func regionalRoutesAreNotSubwaySymbols() {
		#expect(Display.routeSymbol("PATH-HOB-33") == nil)
		#expect(Display.routeSymbol("NJT-HBLR") == nil)
	}
}
