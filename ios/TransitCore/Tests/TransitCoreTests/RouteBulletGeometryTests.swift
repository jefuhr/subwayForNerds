import Foundation
#if canImport(CoreText)
import CoreText
#endif
import Testing
@testable import TransitCore

/// Every measure of a drawn bullet is proportional to its side, so the label and
/// its circle or diamond grow together at every Dynamic Type size.
struct RouteBulletGeometryTests {
	private let routes = ["1", "4", "6", "6X", "7X", "A", "B", "FX", "G", "J", "L", "M", "N", "Q", "R", "S", "W", "Z", "GS", "SI"]
	/// Default small and regular sides, and both scaled past the largest accessibility size.
	private let sides = [RouteBulletGeometry.smallSide, RouteBulletGeometry.regularSide, 90, 120]

	@Test func defaultSizesAreUnchanged() {
		#expect(RouteBulletGeometry.smallSide == 25)
		#expect(RouteBulletGeometry.regularSide == 34)
		let local = Display.routeSymbol("A")!, express = Display.routeSymbol("6X")!, sir = Display.routeSymbol("SI")!
		#expect(abs(RouteBulletGeometry.labelSize(local, side: 25) - 15.5) < 0.001)
		#expect(abs(RouteBulletGeometry.labelSize(express, side: 25) - 12.09) < 0.001)
		#expect(abs(RouteBulletGeometry.labelSize(sir, side: 25) - 8.68) < 0.001)
		#expect(abs(RouteBulletGeometry.drawnSide(express, side: 25) - 29.5) < 0.001)
		#expect(RouteBulletGeometry.drawnSide(local, side: 25) == 25)
	}

	@Test func labelAndShapeScaleTogether() {
		for route in routes {
			let symbol = Display.routeSymbol(route)!
			let base = RouteBulletGeometry.labelSize(symbol, side: 25) / 25
			for side in sides {
				#expect(abs(RouteBulletGeometry.labelSize(symbol, side: side) / side - base) < 1e-9, "\(route) at \(side)")
				#expect(abs(RouteBulletGeometry.drawnSide(symbol, side: side) / side - RouteBulletGeometry.drawnSide(symbol, side: 25) / 25) < 1e-9)
			}
		}
	}

	/// The selection ring leaves the same gap around a diamond's points as around a circle.
	@Test func selectionRingClearsTheDrawnShape() {
		let ring = 2.0
		for side in sides {
			for route in ["6", "6X", "7X", "FX", "Q"] {
				let symbol = Display.routeSymbol(route)!
				let padding = RouteBulletGeometry.selectionPadding(symbol, side: side, ring: ring)
				let innerRadius = side / 2 + padding - ring
				let drawnRadius = RouteBulletGeometry.drawnSide(symbol, side: side) / 2
				#expect(innerRadius - drawnRadius >= 1 - 1e-9, "\(route) at \(side)")
			}
			// Circles keep the padding they had before express diamonds.
			#expect(RouteBulletGeometry.selectionPadding(Display.routeSymbol("6")!, side: 25, ring: ring) == 3)
		}
	}

	/// A departure row has room for the diamond's points at the default size. As the side
	/// grows, the extra room keeps the points that same distance inside the row.
	@Test func expressPointsGetRoomBeyondTheDefaultSize() {
		let express = Display.routeSymbol("7X")!, local = Display.routeSymbol("7")!
		#expect(RouteBulletGeometry.extraPointRoom(express, side: 25) == 0)
		#expect(RouteBulletGeometry.extraPointRoom(local, side: 90) == 0)
		#expect(RouteBulletGeometry.extraPointRoom(nil, side: 90) == 0)
		for side in sides {
			let overhang = (RouteBulletGeometry.drawnSide(express, side: side) - side) / 2
			#expect(abs(overhang - RouteBulletGeometry.extraPointRoom(express, side: side) - 25 * RouteBulletGeometry.diamondOverhang) < 1e-9, "at \(side)")
		}
	}

	#if canImport(CoreText)
	/// The rendered Helvetica Bold glyphs stay inside the circle or diamond at every size.
	@Test func helveticaBoldLabelsStayInsideTheirShape() throws {
		for route in routes {
			let symbol = Display.routeSymbol(route)!
			for side in sides {
				let font = CTFontCreateWithName("Helvetica-Bold" as CFString, RouteBulletGeometry.labelSize(symbol, side: side), nil)
				#expect(CTFontCopyPostScriptName(font) as String == "Helvetica-Bold")
				let line = CTLineCreateWithAttributedString(NSAttributedString(string: symbol.label, attributes: [kCTFontAttributeName as NSAttributedString.Key: font]))
				let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
				// SwiftUI centers the line's typographic box; measure the inked glyphs from that center.
				let width = CTLineGetTypographicBounds(line, nil, nil, nil)
				let ascent = CTFontGetAscent(font), descent = CTFontGetDescent(font)
				let center = (x: width / 2, y: (ascent - descent) / 2)
				let corners = [(bounds.minX, bounds.minY), (bounds.maxX, bounds.minY), (bounds.minX, bounds.maxY), (bounds.maxX, bounds.maxY)].map { (abs($0.0 - center.x), abs($0.1 - center.y)) }
				let drawn = RouteBulletGeometry.drawnSide(symbol, side: side) / 2
				for (x, y) in corners {
					if symbol.express { #expect(x + y <= drawn, "\(route) at \(side)") }
					else { #expect((x * x + y * y).squareRoot() <= side / 2, "\(route) at \(side)") }
				}
			}
		}
	}
	#endif
}
