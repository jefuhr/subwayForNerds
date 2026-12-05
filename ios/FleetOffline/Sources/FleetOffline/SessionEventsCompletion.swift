import Foundation

/// Owns the system's completion handler for one background session's events, so it runs exactly
/// once on every path: after the session reports its events finished, or at once when the app
/// cannot open the session's store and no events will be reported.
@MainActor public final class SessionEventsCompletion {
	private var handler: (() -> Void)?

	public init() {}

	public var isWaiting: Bool { handler != nil }

	/// Keeps the handler. One still waiting is finished first, since each is owed exactly one call.
	public func store(_ handler: @escaping () -> Void) {
		finish()
		self.handler = handler
	}

	/// Calls and forgets the waiting handler, if any.
	public func finish() {
		let waiting = handler
		handler = nil
		waiting?()
	}
}
