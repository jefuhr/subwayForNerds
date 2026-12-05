import SwiftUI
import TransitCore

struct RouteStrip: View {
	let routes: [String]
	var body: some View {
		FlowLayout(spacing: 4) { ForEach(Array(routes.enumerated()), id: \.offset) { _, route in RouteBullet(route: route, small: true) } }
	}
}

/// Wraps children onto further lines instead of truncating them.
struct FlowLayout: Layout {
	var spacing: CGFloat = 4
	func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
		let frames = arrange(subviews, width: proposal.width ?? .infinity)
		return CGSize(width: frames.map(\.maxX).max() ?? 0, height: frames.map(\.maxY).max() ?? 0)
	}
	func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
		for (subview, frame) in zip(subviews, arrange(subviews, width: bounds.width)) {
			subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), proposal: ProposedViewSize(frame.size))
		}
	}
	private func arrange(_ subviews: Subviews, width: CGFloat) -> [CGRect] {
		var frames: [CGRect] = []
		var x: CGFloat = 0, y: CGFloat = 0, lineHeight: CGFloat = 0
		for subview in subviews {
			let size = subview.sizeThatFits(.unspecified)
			if x > 0 && x + size.width > width { x = 0; y += lineHeight + spacing; lineHeight = 0 }
			frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
			x += size.width + spacing
			lineHeight = max(lineHeight, size.height)
		}
		return frames
	}
}

/// Section titles sized for dense lists; the system header style is as large as row content.
struct ListHeader: View {
	let title: String
	init(_ title: String) { self.title = title }
	var body: some View { Text(title).font(.footnote.weight(.semibold)).foregroundStyle(.secondary).textCase(nil) }
}

/// The installed bundle's marketing version and build number, such as "0.8.0 (1)".
enum AppVersion {
	static var label: String {
		let info = Bundle.main.infoDictionary
		let version = info?["CFBundleShortVersionString"] as? String ?? "Unknown"
		return (info?["CFBundleVersion"] as? String).map { "\(version) (\($0))" } ?? version
	}
}

/// The app version and the MTA licensing statement that store listings require on every screen.
/// This is legal text, not explanatory subtext, so it stays when other grey footers are cut.
struct AppFooter: View {
	@Environment(AppModel.self) private var app
	var body: some View {
		VStack(alignment: .leading, spacing: 2) {
			Text(verbatim: "Subway Nerds \(AppVersion.label)")
			Text(verbatim: "Officially licensed by the Metropolitan Transportation Authority.")
		}
		.font(.caption2)
		// Hierarchical .secondary is about half the ink, under 3:1 on light themes; this reads at 4.5:1 or better.
		.foregroundStyle(app.theme.footerInk)
		.accessibilityElement(children: .combine)
		.accessibilityIdentifier("app-footer")
	}
}

extension AppTheme {
	/// Secondary ink that reads at 4.5:1 or better on this theme's background, where every footer sits.
	var footerInk: Color { Color(hex: ThemeContrast.secondaryInk(ink: ink.hexValue, background: background.hexValue)) }
}

extension Color {
	/// The 0xRRGGBB value of an opaque sRGB color, such as a theme token made with `Color(hex:)`.
	var hexValue: UInt32 {
		let resolved = resolve(in: EnvironmentValues())
		func channel(_ value: Float) -> UInt32 { UInt32((min(max(value, 0), 1) * 255).rounded()) }
		return channel(resolved.red) << 16 | channel(resolved.green) << 8 | channel(resolved.blue)
	}
}

/// The last section of every list: an empty section whose footer is ``AppFooter``.
struct AppFooterSection: View {
	var body: some View {
		Section {} footer: { AppFooter().frame(maxWidth: .infinity, alignment: .leading) }
	}
}

struct Notice: View {
	let text: String
	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: 6) {
			Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
			Text(text).foregroundStyle(.secondary)
		}
		.font(.footnote).accessibilityElement(children: .combine)
	}
}

/// A determinate bar in place of a spinner: what is loading, how far along it is, and the step in progress.
/// Exact percents show plainly, estimates with "~", and work nothing can measure yet shows none.
struct LoadingBar: View {
	@Environment(AppModel.self) private var app
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	let title: String
	let progress: LoadProgress
	var body: some View {
		VStack(alignment: .leading, spacing: 5) {
			HStack(alignment: .firstTextBaseline, spacing: 8) {
				Text(title).font(.subheadline.weight(.semibold))
				Spacer(minLength: 4)
				if let percent = progress.percentLabel { Text(percent).font(.subheadline.weight(.semibold).monospacedDigit()) }
			}
			// Only the bar eases; animating the texts too would crossfade old and new numbers.
			ProgressView(value: progress.fraction ?? 0).tint(app.theme.accent)
				.animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: progress.fraction)
			Text(progress.detail).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
		}
		.padding(.vertical, 4)
		.accessibilityElement(children: .ignore)
		.accessibilityLabel(title)
		.accessibilityValue([progress.spokenPercent, progress.detail].compactMap { $0 }.joined(separator: ". "))
	}
}

/// Hands a request's progress to main-actor state such as a view's `@State`.
func onMain(_ update: @escaping @MainActor @Sendable (TransferProgress) -> Void) -> TransferProgressHandler {
	{ progress in await update(progress) }
}

/// One aligned table row for all feeds instead of a two-line row per feed.
struct SourcesView: View {
	@Environment(AppModel.self) private var app
	let sources: [SourceState]
	let now: TimeInterval
	var body: some View {
		Grid(alignment: .leading, horizontalSpacing: 8, verticalSpacing: 4) {
			ForEach(sources) { source in
				GridRow {
					Circle()
						.fill(source.error == nil && Display.freshness(source, now: now) == .live ? app.theme.accent : Color.orange)
						.frame(width: 6, height: 6)
					Text(source.id).fontWeight(.semibold)
					Text(Display.ageLabel(source.timestamp, now: now)).gridColumnAlignment(.trailing)
					Text("fetched \(Display.ageLabel(source.fetchedAt, now: now))").foregroundStyle(.secondary)
				}
				.accessibilityElement(children: .combine)
				if let error = source.error {
					GridRow {
						Color.clear.gridCellUnsizedAxes([.horizontal, .vertical])
						Text(error).foregroundStyle(.secondary).gridCellColumns(3)
					}
				}
			}
		}
		.font(.caption2.monospacedDigit())
	}
}

private func changeText(_ change: TripChange, stale: Bool) -> String {
	"\(stale ? "Last known · " : "")\(change.label)\(change.advisory == true ? " · advisory" : "")"
}

extension Color {
	/// Unplanned changes and major slowdowns, matching the web board's red.
	static let unplanned = Color(hex: 0xE53935)
}

/// Colors follow the web board: amber for planned or scheduled, red for unplanned.
private struct ChangeGlyph: View {
	let change: TripChange
	let stale: Bool
	var body: some View {
		Image(systemName: stale || change.classification == "scheduled" ? "clock.fill" : "exclamationmark.triangle.fill")
			.foregroundStyle(change.classification == "unplanned" ? Color.unplanned : ["planned", "scheduled"].contains(change.classification) ? Color(hex: 0xD5A000) : .orange)
	}
}

/// Estimated slow zones use the warning orange; major slowdowns read as strongly as unplanned changes.
struct SlowZoneIcon: View {
	let disruption: Bool
	var body: some View {
		Image(systemName: "tortoise.fill")
			.foregroundStyle(disruption ? Color.unplanned : .orange)
			.accessibilityLabel(disruption ? "Estimated major slowdown" : "Estimated slow zone")
	}
}

/// Rows show icons only; train details list the full text.
struct ChangeIcons: View {
	let changes: [TripChange]
	var alerts: [String] = []
	let now: TimeInterval
	var cached = false
	var body: some View {
		if !changes.isEmpty || !alerts.isEmpty {
			HStack(spacing: 3) {
				ForEach(changes.prefix(4)) { change in
					let stale = Display.changeStale(change, now: now, cached: cached)
					ChangeGlyph(change: change, stale: stale)
						.accessibilityLabel("\(change.classification) · \(changeText(change, stale: stale))")
				}
				if changes.count > 4 { Text("+\(changes.count - 4)").foregroundStyle(.secondary) }
				if !alerts.isEmpty {
					Image(systemName: "exclamationmark.bubble.fill").foregroundStyle(.orange)
						.accessibilityLabel("Alert · " + alerts.joined(separator: " · "))
				}
			}
			.font(.caption2)
		}
	}
}

struct ChangesSection: View {
	let changes: [TripChange]
	let now: TimeInterval
	var cached = false
	var body: some View {
		if !changes.isEmpty {
			Section {
				ForEach(changes) { change in
					let stale = Display.changeStale(change, now: now, cached: cached)
					DisclosureGroup {
						VStack(alignment: .leading, spacing: 3) {
							if let description = change.description { Text(description).font(.footnote) }
							Text(change.classification.capitalized + " · " + change.kind)
							if let before = change.before, let after = change.after { Text("\(before) → \(after)") }
							if !change.affectedStops.isEmpty { Text("Affected stops: " + change.affectedStops.joined(separator: ", ")) }
							ForEach(Array(change.evidence.enumerated()), id: \.offset) { _, evidence in
								Text("\(evidence.source) · \(Display.ageLabel(evidence.timestamp, now: now))\(evidence.unavailable == true ? " · unavailable" : "")").foregroundStyle(.secondary)
							}
							if !change.alertIds.isEmpty { Text("Alert IDs: " + change.alertIds.joined(separator: ", ")).textSelection(.enabled) }
						}
						.font(.caption)
					} label: {
						HStack(alignment: .firstTextBaseline, spacing: 6) {
							ChangeGlyph(change: change, stale: stale)
							Text(changeText(change, stale: stale))
						}
						.font(.footnote)
						.accessibilityElement(children: .combine)
						.accessibilityLabel("\(change.classification) · \(changeText(change, stale: stale))")
					}
				}
			} header: { ListHeader("Different from normal") }
		}
	}
}

/// Small labeled values in as many columns as fit (two on a phone), for identifiers that do not need a row each.
struct FactGrid: View {
	let facts: [(label: String, value: String)]
	var body: some View {
		LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 12, alignment: .topLeading)], alignment: .leading, spacing: 8) {
			ForEach(Array(facts.enumerated()), id: \.offset) { _, fact in
				VStack(alignment: .leading, spacing: 1) {
					Text(fact.label).font(.caption2).foregroundStyle(.secondary)
					Text(fact.value).font(.subheadline)
				}
				.accessibilityElement(children: .combine)
			}
		}
	}
}

struct RawJSONView<Value: Encodable>: View {
	let value: Value
	var title = "Decoded feed & identifiers"
	private var json: String {
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
		return (try? encoder.encode(value)).flatMap { String(data: $0, encoding: .utf8) } ?? "Unavailable"
	}
	var body: some View {
		DisclosureGroup(title) {
			ScrollView(.horizontal) { Text(json).font(.system(.caption, design: .monospaced)).textSelection(.enabled) }
		}
	}
}

func boroughName(_ borough: String) -> String {
	["NJ": "New Jersey", "M": "Manhattan", "B": "Brooklyn", "Bk": "Brooklyn", "Bx": "Bronx", "Q": "Queens", "SI": "Staten Island"][borough] ?? borough
}

func easternDate(_ timestamp: TimeInterval, timeFormat: TimeFormat = .twelveHour) -> String {
	let formatter = DateFormatter()
	formatter.locale = Locale(identifier: "en_US_POSIX")
	formatter.timeZone = TimeZone(identifier: "America/New_York")
	formatter.dateStyle = .medium
	formatter.timeStyle = .short
	if timeFormat == .twentyFourHour { formatter.dateFormat = "MMM d, yyyy 'at' HH:mm" }
	return formatter.string(from: Date(timeIntervalSince1970: timestamp)) + " ET"
}

func poll(every seconds: Double, action: @escaping @MainActor () async -> Void) async {
	while !Task.isCancelled {
		await action()
		do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
	}
}
