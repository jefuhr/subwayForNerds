import Foundation

/// WCAG contrast for theme colors written as 0xRRGGBB.
public enum ThemeContrast {
	/// WCAG relative luminance of an opaque sRGB color.
	public static func luminance(_ rgb: UInt32) -> Double {
		func channel(_ value: UInt32) -> Double {
			let c = Double(value & 255) / 255
			return c <= 0.03928 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
		}
		return 0.2126 * channel(rgb >> 16) + 0.7152 * channel(rgb >> 8) + 0.0722 * channel(rgb)
	}

	public static func ratio(_ a: UInt32, _ b: UInt32) -> Double {
		let (x, y) = (luminance(a), luminance(b))
		return (max(x, y) + 0.05) / (min(x, y) + 0.05)
	}

	/// `ink` mixed with `background`, `inkShare` of the way from the background to the ink, per sRGB channel.
	public static func mix(ink: UInt32, background: UInt32, inkShare: Double) -> UInt32 {
		func channel(_ shift: UInt32) -> UInt32 {
			let (i, b) = (Double((ink >> shift) & 255), Double((background >> shift) & 255))
			return UInt32((b + (i - b) * inkShare).rounded()) << shift
		}
		return channel(16) | channel(8) | channel(0)
	}

	/// Secondary text for a theme: the ink 72% of the way from the background, the same starting point as
	/// Android's muted color, moved toward the full ink only as far as needed to read at `minimum`:1.
	public static func secondaryInk(ink: UInt32, background: UInt32, minimum: Double = 4.5) -> UInt32 {
		for step in 0...14 {
			let color = mix(ink: ink, background: background, inkShare: min(1, 0.72 + Double(step) * 0.02))
			if ratio(color, background) >= minimum { return color }
		}
		return ink
	}
}
