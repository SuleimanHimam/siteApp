package com.siteapp.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * One field, two jobs. Getting the guess wrong is annoying in both directions -
 * searching for an intranet address, or looking up a hostname that was meant to
 * be a sentence - so the rule is pinned down here rather than left to taste.
 */
class OmniboxTest {

    @Test
    fun `addresses are recognised without a scheme`() {
        assertTrue(Omnibox.looksLikeAddress("example.com"))
        assertTrue(Omnibox.looksLikeAddress("example.com/path?q=1"))
        assertTrue(Omnibox.looksLikeAddress("sub.example.co.uk"))
        assertTrue(Omnibox.looksLikeAddress("localhost:3000"))
        assertTrue(Omnibox.looksLikeAddress("46.43.95.122:8080"))
        assertTrue(Omnibox.looksLikeAddress("46.43.95.122:8080/#/login"))
    }

    @Test
    fun `words are not addresses`() {
        assertFalse(Omnibox.looksLikeAddress("site app"))
        assertFalse(Omnibox.looksLikeAddress("how to install a pwa"))
        // A host inside a sentence is still a sentence.
        assertFalse(Omnibox.looksLikeAddress("what is example.com"))
        assertFalse(Omnibox.looksLikeAddress("cheese"))
        assertFalse(Omnibox.looksLikeAddress(""))
    }

    @Test
    fun `bare ip addresses get http, names get https`() {
        assertEquals("http://46.43.95.122:8080", Omnibox.resolve("46.43.95.122:8080"))
        assertEquals("http://localhost:3000", Omnibox.resolve("localhost:3000"))
        assertEquals("https://example.com", Omnibox.resolve("example.com"))
    }

    @Test
    fun `an explicit scheme is kept`() {
        assertEquals("http://example.com/a", Omnibox.resolve("http://example.com/a"))
        assertEquals("https://example.com/a#b", Omnibox.resolve("https://example.com/a#b"))
    }

    @Test
    fun `anything else becomes a search`() {
        val search = Omnibox.resolve("site app browser")
        assertTrue(search.startsWith("https://duckduckgo.com/?q="))
        assertTrue(search.contains("site+app+browser"))
        // A scheme we cannot render is not ours to load.
        assertTrue(Omnibox.resolve("mailto:someone@example.com").startsWith("https://duckduckgo.com/"))
        assertTrue(Omnibox.resolve("javascript:alert(1)").startsWith("https://duckduckgo.com/"))
    }

    @Test
    fun `the bar shows the host, not the whole url`() {
        assertEquals("example.com", Omnibox.display("https://www.example.com/a/b?c=d#e"))
        assertEquals("46.43.95.122:8080", Omnibox.display("http://46.43.95.122:8080/#/login"))
        assertEquals("", Omnibox.display("about:blank"))
        assertEquals("", Omnibox.display(null))
    }

    @Test
    fun `only real pages can be installed`() {
        assertTrue(Omnibox.installable("https://example.com/"))
        assertFalse(Omnibox.installable("about:blank"))
        assertFalse(Omnibox.installable(null))
        assertFalse(Omnibox.installable("data:text/html,<p>hi"))
    }
}
