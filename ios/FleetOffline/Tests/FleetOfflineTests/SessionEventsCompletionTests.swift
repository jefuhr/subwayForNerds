import Foundation
import Testing
@testable import FleetOffline

/// Review R3: the system's background-session completion handler runs exactly once on every path,
/// including a wake whose store could not be opened.
@MainActor @Suite struct SessionEventsCompletionTests {
	@Test func storedHandlerRunsOnceWhenFinished() {
		let completion = SessionEventsCompletion()
		var calls = 0
		completion.store { calls += 1 }
		#expect(completion.isWaiting)
		completion.finish()
		completion.finish()
		#expect(calls == 1 && !completion.isWaiting)
	}

	@Test func finishingWithNothingStoredDoesNothing() {
		let completion = SessionEventsCompletion()
		completion.finish()
		#expect(!completion.isWaiting)
	}

	@Test func aNewHandlerFirstFinishesTheOneItReplaces() {
		let completion = SessionEventsCompletion()
		var first = 0, second = 0
		completion.store { first += 1 }
		completion.store { second += 1 }
		#expect(first == 1 && second == 0)
		completion.finish()
		#expect(first == 1 && second == 1)
	}

	@Test func storeFailureFinishesImmediately() {
		let completion = SessionEventsCompletion()
		var calls = 0
		completion.store { calls += 1 }
		// The store could not be opened, so no session delegate will ever report the events finished.
		completion.finish()
		#expect(calls == 1 && !completion.isWaiting)
	}
}
