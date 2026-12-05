import Foundation
@testable import FleetOffline

/// Serves fleet archives to an ephemeral session. Routes are keyed by full URL, so tests that
/// run in parallel each use their own host and never share a response.
final class ArchiveStub: URLProtocol, @unchecked Sendable {
	struct Route: Sendable {
		var status = 200
		var body = Data()
		/// The URL the response claims to come from, standing in for a redirect a background session followed.
		var responseURL: URL?
		var pieces = 4
		var pause: Duration = .milliseconds(30)
		/// Sends every piece but never finishes, until the task is canceled.
		var stall = false
	}

	private static let lock = NSLock()
	nonisolated(unsafe) private static var routes: [String: Route] = [:]
	nonisolated(unsafe) private static var counts: [String: Int] = [:]
	private var worker: Task<Void, Never>?

	static func serve(_ url: URL, _ route: Route) { lock.withLock { routes[url.absoluteString] = route } }
	static func requests(_ url: URL) -> Int { lock.withLock { counts[url.absoluteString] ?? 0 } }
	static func configuration() -> URLSessionConfiguration {
		let configuration = URLSessionConfiguration.ephemeral
		configuration.protocolClasses = [ArchiveStub.self]
		return configuration
	}
	/// A fresh origin for one test, on HTTPS so the store accepts it.
	static func origin() -> URL { URL(string: "https://\(UUID().uuidString.lowercased()).fleet.test/api/v1/")! }

	override class func canInit(with request: URLRequest) -> Bool { true }
	override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

	override func startLoading() {
		let url = request.url!
		let route = Self.lock.withLock { () -> Route? in
			Self.counts[url.absoluteString, default: 0] += 1
			return Self.routes[url.absoluteString]
		}
		guard let route else {
			client?.urlProtocol(self, didFailWithError: URLError(.fileDoesNotExist))
			return
		}
		let response = HTTPURLResponse(url: route.responseURL ?? url, statusCode: route.status, httpVersion: "HTTP/1.1",
			headerFields: ["Content-Length": String(route.body.count), "Content-Type": "application/gzip"])!
		client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
		let pieces = max(1, min(route.pieces, route.body.count))
		let loader = Loader(stub: self, client: client)
		worker = Task.detached {
			for index in 0..<pieces {
				try? await Task.sleep(for: route.pause)
				if Task.isCancelled { return }
				let start = index * route.body.count / pieces, end = (index + 1) * route.body.count / pieces
				if end > start { loader.client?.urlProtocol(loader.stub, didLoad: route.body.subdata(in: start..<end)) }
			}
			while route.stall, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(50)) }
			if !Task.isCancelled { loader.client?.urlProtocolDidFinishLoading(loader.stub) }
		}
	}

	override func stopLoading() { worker?.cancel() }

	/// URLSession serializes a protocol's client calls itself; the stub only feeds it from one task.
	private struct Loader: @unchecked Sendable {
		let stub: URLProtocol
		let client: (any URLProtocolClient)?
	}
}

/// Collects a transfer's or coordinator's stream until a condition holds.
actor Collector<Value: Sendable> {
	private(set) var values: [Value] = []
	init(_ stream: AsyncStream<Value>) {
		Task { await self.consume(stream) }
	}
	private func consume(_ stream: AsyncStream<Value>) async {
		for await value in stream { values.append(value) }
	}
	/// Polls until `condition` matches the values so far; returns them either way.
	func wait(timeout: Duration = .seconds(10), until condition: @Sendable ([Value]) -> Bool) async -> [Value] {
		let deadline = ContinuousClock.now + timeout
		while !condition(values), ContinuousClock.now < deadline {
			try? await Task.sleep(for: .milliseconds(10))
		}
		return values
	}
}
