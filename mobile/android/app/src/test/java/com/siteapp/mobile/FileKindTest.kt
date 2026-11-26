package com.siteapp.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Deciding what to open in the viewer rather than drop in Downloads.
 *
 * Getting this wrong is visible in both directions: a PDF that lands in
 * Downloads is the bug being fixed, and a ZIP opened in a PDF viewer is a blank
 * screen where a download should have been.
 */
class FileKindTest {

    @Test
    fun `the served type is believed first`() {
        assertEquals(FileKind.Kind.PDF, FileKind.of("https://example.com/x", "application/pdf"))
        assertEquals(FileKind.Kind.PDF, FileKind.of("https://example.com/x", "application/pdf; charset=binary"))
        assertEquals(FileKind.Kind.IMAGE, FileKind.of("https://example.com/x", "image/png"))
        assertEquals(FileKind.Kind.OTHER, FileKind.of("https://example.com/x.pdf", "application/zip"))
    }

    @Test
    fun `a useless type falls back to the extension`() {
        assertEquals(FileKind.Kind.PDF, FileKind.of("https://example.com/invoice.pdf", "application/octet-stream"))
        assertEquals(FileKind.Kind.PDF, FileKind.of("https://example.com/invoice.PDF", null))
        assertEquals(FileKind.Kind.IMAGE, FileKind.of("https://example.com/photo.jpg", ""))
    }

    @Test
    fun `a query string is not part of the extension`() {
        assertEquals(FileKind.Kind.PDF, FileKind.of("https://example.com/report.pdf?token=abc123", null))
        assertEquals(FileKind.Kind.PDF, FileKind.of("https://example.com/report.pdf#page=2", null))
        assertEquals("pdf", FileKind.extensionOf("https://example.com/a/b/report.pdf?x=1#y"))
    }

    @Test
    fun `everything else is a download`() {
        assertEquals(FileKind.Kind.OTHER, FileKind.of("https://example.com/setup.exe", null))
        assertEquals(FileKind.Kind.OTHER, FileKind.of("https://example.com/report", null))
        // An SVG is a document that can carry script; it belongs in a browser
        // engine's sandbox, not in an image decoder.
        assertEquals(FileKind.Kind.OTHER, FileKind.of("https://example.com/logo.svg", "image/svg+xml"))
        assertFalse(FileKind.previewable("https://example.com/archive.zip", "application/zip"))
        assertTrue(FileKind.previewable("https://example.com/invoice.pdf", null))
    }

    @Test
    fun `the name comes from the server when it sent one`() {
        assertEquals(
            "Invoice_2026.pdf",
            FileKind.nameFor("https://example.com/d?id=9", "attachment; filename=\"Invoice_2026.pdf\""),
        )
        assertEquals(
            "تقرير.pdf",
            FileKind.nameFor("https://x/d", "attachment; filename*=UTF-8''%D8%AA%D9%82%D8%B1%D9%8A%D8%B1.pdf"),
        )
    }

    @Test
    fun `otherwise the name comes from the address`() {
        assertEquals("report.pdf", FileKind.nameFor("https://example.com/files/report.pdf?token=x"))
        assertEquals("file", FileKind.nameFor("https://example.com/"))
    }

    @Test
    fun `a filename cannot escape the folder it is written to`() {
        // A server that sends a path is either broken or hostile; either way
        // the file goes in the viewer's own folder under a plain name.
        val name = FileKind.nameFor("https://x/d", "attachment; filename=\"../../etc/passwd\"")
        assertFalse(name.contains("/"))
        assertFalse(name.contains("\\"))
        assertEquals("passwd", name)
    }
}
