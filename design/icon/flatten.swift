// Re-encodes PNGs in place without an alpha channel. App Store Connect rejects an
// app icon that has one, even when every pixel is opaque.
//   swift design/icon/flatten.swift <file.png>...
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

for path in CommandLine.arguments.dropFirst() {
	let url = URL(fileURLWithPath: path)
	guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
		let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
		let space = CGColorSpace(name: CGColorSpace.sRGB),
		let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
	else { fatalError("cannot read \(path)") }
	context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
	guard let flat = context.makeImage(),
		let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)
	else { fatalError("cannot write \(path)") }
	CGImageDestinationAddImage(destination, flat, nil)
	guard CGImageDestinationFinalize(destination) else { fatalError("cannot finish \(path)") }
}
