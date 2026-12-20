import SwiftUI
import TransitCore

struct RouteBullet: View {
	let route: String
	var small = false
	/// Widgets use exact sizes so rows can be measured; the app keeps text styles for Dynamic Type.
	var diameter: Double?
	/// Tinted widgets draw every view in one color, so the label is cut out of its badge instead.
	var knockout = false
	/// The bullet's side follows Dynamic Type, and its label is sized from the side, so
	/// the letter and its circle or diamond grow together instead of separately.
	@ScaledMetric(relativeTo: .caption) private var smallSide = RouteBulletGeometry.smallSide
	@ScaledMetric(relativeTo: .body) private var regularSide = RouteBulletGeometry.regularSide
	private var color: Color { Color(hex: TrackMapRoutes.color(route)) }
	var body: some View {
		if let diameter { sized(diameter) }
		else if let regional = Display.regionalRoute(route) {
			Text(regional.label)
				.font(.system(small ? .caption2 : .caption, weight: .heavy))
				.foregroundStyle(regionalInk)
				.multilineTextAlignment(.center)
				.padding(.horizontal, 8).padding(.vertical, small ? 5 : 8)
				.background { regionalFill(regional) }
				.clipShape(RoundedRectangle(cornerRadius: 7))
				.accessibilityLabel(regional.name)
		} else {
			let symbol = self.symbol
			let side = small ? smallSide : regularSide
			Text(symbol.label)
				.font(.custom(Self.face, fixedSize: RouteBulletGeometry.labelSize(symbol, side: side)))
				.foregroundStyle(lineInk)
				.lineLimit(1)
				.minimumScaleFactor(0.5)
				.frame(width: side, height: side)
				.background(color, in: shape)
				.accessibilityLabel(symbol.accessibilityName)
		}
	}
	/// Drawn to match the MTA route symbols (issue #38): Helvetica Bold, a diamond
	/// for express service, and black letters only on the yellow N/Q/R/W.
	private static let face = "Helvetica-Bold"
	private var symbol: RouteSymbol { Display.routeSymbol(route) ?? RouteSymbol(label: Display.displayRoute(route), express: false, darkInk: false) }
	private var shape: AnyShape { symbol.express ? AnyShape(RouteDiamond()) : AnyShape(Circle()) }
	private var regionalInk: Color { route.hasPrefix("PATH-") && route != "PATH-NWK-WTC" ? .black : .white }
	private var lineInk: Color { symbol.darkInk ? .black : .white }
	@ViewBuilder private func regionalFill(_ regional: RegionalRoute) -> some View {
		if regional.colors.count == 2 {
			LinearGradient(stops: [.init(color: Color(hex: regional.colors[0]), location: 0), .init(color: Color(hex: regional.colors[0]), location: 0.5), .init(color: Color(hex: regional.colors[1]), location: 0.5), .init(color: Color(hex: regional.colors[1]), location: 1)], startPoint: .topLeading, endPoint: .bottomTrailing)
		} else { Color(hex: regional.colors[0]) }
	}
	/// Fixed-size badge for widgets. Regional names keep the row height and grow
	/// sideways; where the name does not fit, the line's color alone remains.
	@ViewBuilder private func sized(_ diameter: Double) -> some View {
		if let regional = Display.regionalRoute(route) {
			ViewThatFits(in: .horizontal) {
				cutout(Text(regional.label).font(.system(size: diameter * 0.52, weight: .heavy)).foregroundStyle(regionalInk).lineLimit(1))
					.padding(.horizontal, diameter * 0.28).frame(height: diameter).fixedSize()
					.background { if knockout { Color.white } else { regionalFill(regional) } }
				Color.clear.frame(width: diameter * 1.5, height: diameter)
					.background { if knockout { Color.white } else { regionalFill(regional) } }
			}
			.clipShape(RoundedRectangle(cornerRadius: diameter * 0.3, style: .continuous))
			.compositingGroup()
			.accessibilityElement(children: .ignore)
			.accessibilityLabel(regional.name)
		} else {
			cutout(Text(symbol.label).font(.custom(Self.face, fixedSize: RouteBulletGeometry.labelSize(symbol, side: diameter))).foregroundStyle(lineInk).lineLimit(1).minimumScaleFactor(0.6))
				.frame(width: diameter, height: diameter)
				.background(knockout ? Color.white : color, in: shape)
				.compositingGroup()
				.accessibilityLabel(symbol.accessibilityName)
		}
	}
	@ViewBuilder private func cutout(_ label: some View) -> some View {
		if knockout { label.blendMode(.destinationOut) } else { label }
	}
}

/// The MTA express symbol: a square standing on its corner. It is drawn slightly
/// larger than its frame so it reads at the same weight as the round bullets.
struct RouteDiamond: Shape {
	func path(in rect: CGRect) -> Path {
		let r = rect.insetBy(dx: -rect.width * RouteBulletGeometry.diamondOverhang, dy: -rect.height * RouteBulletGeometry.diamondOverhang)
		var path = Path()
		path.move(to: CGPoint(x: r.midX, y: r.minY))
		path.addLine(to: CGPoint(x: r.maxX, y: r.midY))
		path.addLine(to: CGPoint(x: r.midX, y: r.maxY))
		path.addLine(to: CGPoint(x: r.minX, y: r.midY))
		path.closeSubpath()
		return path
	}
}
