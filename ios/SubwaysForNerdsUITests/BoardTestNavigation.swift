import XCTest

/// SwiftUI Lists only materialize nearby rows. Navigation is based on the
/// ordered accessibility landmarks of the current screen, not on blind
/// repeated swipes or an assumed scroll offset.
@MainActor private struct BoardTestNavigator {
	let app: XCUIApplication

	struct Landmark {
		let name: String
		let rank: Int
		let element: XCUIElement
		var identifier: String? = nil
	}

	func landmark(_ id: String, _ rank: Int) -> Landmark {
		Landmark(name: id, rank: rank, element: app.descendants(matching: .any)[id].firstMatch, identifier: id)
	}

	var board: [Landmark] {
		[
			landmark("selectedStation", 0), landmark("boardViews", 1), landmark("directionFilter", 2),
			landmark("allLines", 3),
			landmark("app-footer", 20)
		]
	}
	func verticalPosition(_ element: XCUIElement) -> CGFloat? {
		guard element.exists else { return nil }
		let frame = element.frame, screen = app.frame
		guard !frame.isEmpty, screen.height > 0, frame.midY.isFinite else { return nil }
		return (frame.midY - screen.minY) / screen.height
	}

	func visible(_ element: XCUIElement) -> Bool {
		verticalPosition(element).map { (0.12...0.85).contains($0) } ?? false
	}

	private func visibleLandmarks(_ landmarks: [Landmark]) -> [Landmark] {
		// Resolve the realized identifier anchors in one query rather
		// than probing every off-screen identifier individually.
		let ids = landmarks.compactMap(\.identifier)
		let realized = app.descendants(matching: .any)
			.matching(NSPredicate(format: "identifier IN %@", ids)).allElementsBoundByIndex
		let visibleIDs = Set(realized.filter { visible($0) }.map(\.identifier))
		return landmarks.filter { point in
			if let id = point.identifier { return visibleIDs.contains(id) }
			return visible(point.element)
		}
	}

	func location(_ landmarks: [Landmark]) -> String {
		let visibleNames = visibleLandmarks(landmarks).map(\.name)
		let screen = app.navigationBars.firstMatch
		return "\(screen.exists ? screen.identifier : "unknown screen"); visible landmarks: \(visibleNames.joined(separator: ", "))"
	}

	/// A small, controlled drag; positive offset moves down the list, negative
	/// offset moves up. Holding at the end avoids inertial full-screen swipes.
	func move(_ offset: CGFloat) {
		let distance = min(0.44, max(0.07, abs(offset)))
		let start: CGFloat = offset > 0 ? 0.70 : 0.25
		let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: start))
		let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: start - (offset > 0 ? distance : -distance)))
		from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.1)
	}

	/// Re-evaluate the target and visible neighbors after every drag. A target
	/// bracketed by visible landmarks may be dynamically absent; wait rather
	/// than wandering past it. Bound time and moves in each direction.
	func seek(_ target: Landmark, among landmarks: [Landmark], until deadline: Date,
			  band: ClosedRange<CGFloat> = 0.20...0.73, hittable: Bool = false) -> Bool {
		var earlierMoves = 0, laterMoves = 0
		while Date() < deadline {
			let offset: CGFloat
			if let y = verticalPosition(target.element) {
				if band.contains(y) {
					if !hittable || target.element.isHittable { return true }
					Thread.sleep(forTimeInterval: 0.15)
					continue
				}
				offset = y - (band.lowerBound + band.upperBound) / 2
			} else {
				let visibleRanks = visibleLandmarks(landmarks).map(\.rank)
				if let last = visibleRanks.max(), last < target.rank { offset = 0.44 }
				else if let first = visibleRanks.min(), first > target.rank { offset = -0.44 }
				else {
					// No directional evidence (or target is between the
					// visible anchors). Wait for SwiftUI to materialize it.
					Thread.sleep(forTimeInterval: 0.2)
					continue
				}
			}
			if offset > 0 {
				guard laterMoves < 18 else { return false }; laterMoves += 1
			} else {
				guard earlierMoves < 18 else { return false }; earlierMoves += 1
			}
			move(offset)
		}
		return false
	}

}

extension XCTestCase {
	@MainActor func requireBoardDeparture(_ departure: XCUIElement, in app: XCUIApplication) {
		let nav = BoardTestNavigator(app: app)
		let target = BoardTestNavigator.Landmark(name: "first departure", rank: 10, element: departure)
		XCTAssertTrue(nav.seek(target, among: nav.board, until: Date().addingTimeInterval(20), hittable: true),
					  "Could not reveal departure; ended at \(nav.location(nav.board))")
	}
}
