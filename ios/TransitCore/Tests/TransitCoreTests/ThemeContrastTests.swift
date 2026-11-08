import Foundation
import Testing
@testable import TransitCore

/// The app footer's legal text must read at 4.5:1 on its surface in every theme. The themes are parsed from
/// the app's own token file, so a new or retuned theme is checked without editing this test.
struct ThemeContrastTests {
	struct Theme: CustomStringConvertible { let id: String; let background: UInt32; let ink: UInt32; var description: String { id } }

	static let themes: [Theme] = {
		let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../../WidgetShared/AppTheme.swift")
		let source = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
		let pattern = /\.init\(id: "([^"]+)".*?background: Color\(hex: 0x([0-9A-Fa-f]{6})\), ink: Color\(hex: 0x([0-9A-Fa-f]{6})\)/
		return source.matches(of: pattern).map { match in
			Theme(id: String(match.1), background: UInt32(match.2, radix: 16)!, ink: UInt32(match.3, radix: 16)!)
		}
	}()

	@Test func everyThemeIsParsed() {
		let ids = Self.themes.map(\.id)
		#expect(ids.count >= 10)
		for id in ["subway", "nyc-ferry", "night", "cinnamoroll", "pompompurin", "burger-king", "windows-xp", "hello-kitty", "kuromi", "hacker"] {
			#expect(ids.contains(id), "\(id) is missing from AppTheme.swift")
		}
	}

	@Test(arguments: themes)
	func footerInkReadsOnTheThemeBackground(theme: Theme) {
		let footer = ThemeContrast.secondaryInk(ink: theme.ink, background: theme.background)
		let ratio = ThemeContrast.ratio(footer, theme.background)
		#expect(ratio >= 4.5, "\(theme.id): #\(String(footer, radix: 16)) on #\(String(theme.background, radix: 16)) is \(ratio):1")
		// Still secondary: lighter than the ink itself unless the theme leaves no room.
		#expect(ratio <= ThemeContrast.ratio(theme.ink, theme.background))
	}

	@Test func ratiosMatchWCAG() {
		#expect(abs(ThemeContrast.ratio(0x000000, 0xFFFFFF) - 21) < 0.001)
		#expect(abs(ThemeContrast.ratio(0xFFFFFF, 0xFFFFFF) - 1) < 0.001)
		// The review's measured light-theme sample: #8296A5 on #F2FAFF.
		#expect(abs(ThemeContrast.ratio(0x8296A5, 0xF2FAFF) - 2.90) < 0.01)
	}
}
