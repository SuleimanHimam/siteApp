package com.siteapp.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The phone and the desktop have to agree about what a manifest means, or the
 * same siteapp.config.json installs as two different apps depending on where
 * you opened it.
 *
 * The expected ids below are not guesses: they are what
 * src/main/core/manifest.js produces for the same input, so this test fails the
 * moment the two implementations drift.
 */
class SiteManifestTest {

    @Test
    fun `ids match the desktop implementation`() {
        assertEquals(
            "5e70ca1e07dad094",
            SiteManifest.deriveId("https://majlis-asla.com/?source=pwa", "مجلس قروي عسلة"),
        )
        assertEquals(
            "c089a53fb81b540d",
            SiteManifest.deriveId("https://mail.example.com/", "Example Mail"),
        )
        assertEquals(
            "0a0c65bb840d1823",
            SiteManifest.deriveId("http://localhost:3000/", "My Project Dashboard"),
        )
    }

    @Test
    fun `ids ignore case, so reinstalling lands on the same profile`() {
        assertEquals(
            SiteManifest.deriveId("https://Example.com/", "Example"),
            SiteManifest.deriveId("https://example.com/", "example"),
        )
    }

    @Test
    fun `bare hosts get https and loopback gets http`() {
        assertEquals("https://example.com", SiteManifest.normaliseUrl("example.com"))
        assertEquals("http://localhost:3000", SiteManifest.normaliseUrl("localhost:3000"))
        assertEquals("http://127.0.0.1:8080", SiteManifest.normaliseUrl("127.0.0.1:8080"))
        assertEquals("https://example.com/app", SiteManifest.normaliseUrl("https://example.com/app"))
    }

    @Test
    fun `bare IP addresses get http, because they never have a certificate`() {
        assertEquals("http://46.43.95.122:5080", SiteManifest.normaliseUrl("46.43.95.122:5080"))
        assertEquals("http://46.43.95.122", SiteManifest.normaliseUrl("46.43.95.122"))
        assertEquals("http://192.168.1.49:8777", SiteManifest.normaliseUrl("192.168.1.49:8777"))
        // An explicit scheme is always respected.
        assertEquals("https://46.43.95.122:5080", SiteManifest.normaliseUrl("https://46.43.95.122:5080"))
        // A named host with a port is still https.
        assertEquals("https://example.com:8443", SiteManifest.normaliseUrl("example.com:8443"))
    }

    @Test
    fun `the scheme rule matches the desktop one`() {
        assertEquals("http", SiteManifest.defaultScheme("46.43.95.122:5080"))
        assertEquals("http", SiteManifest.defaultScheme("localhost:3000"))
        assertEquals("https", SiteManifest.defaultScheme("example.com"))
        assertEquals("https", SiteManifest.defaultScheme("1.example.com"))
    }

    @Test
    fun `anything that is not a web address is refused`() {
        assertNull(SiteManifest.normaliseUrl(""))
        assertNull(SiteManifest.normaliseUrl("ftp://example.com"))
        assertNull(SiteManifest.normaliseUrl("javascript:alert(1)"))
    }

    @Test
    fun `a typed deep link is not the site's front door`() {
        // Installing ".../#/login" must keep that route, not be replaced by
        // whatever the site's own web app manifest points at.
        assertFalse(Discovery.isFrontDoor("http://46.43.95.122:8080/#/login"))
        assertFalse(Discovery.isFrontDoor("https://example.com/app"))
        assertFalse(Discovery.isFrontDoor("https://example.com/?a=1"))
        assertTrue(Discovery.isFrontDoor("https://example.com/"))
        assertTrue(Discovery.isFrontDoor("https://example.com"))
    }

    @Test
    fun `a URL with a fragment survives normalisation`() {
        assertEquals(
            "http://46.43.95.122:8080/#/login",
            SiteManifest.normaliseUrl("46.43.95.122:8080/#/login"),
        )
    }

    @Test
    fun `host patterns cover subdomains but not lookalikes`() {
        assertTrue(SiteManifest.hostMatches("api.x.com", "*.x.com"))
        assertTrue(SiteManifest.hostMatches("x.com", "*.x.com"))
        assertTrue(SiteManifest.hostMatches("x.com", "x.com"))
        assertFalse(SiteManifest.hostMatches("evil.com", "*.x.com"))
        assertFalse(SiteManifest.hostMatches("notx.com", "x.com"))
        // The classic suffix bug: evilx.com must not pass for *.x.com.
        assertFalse(SiteManifest.hostMatches("evilx.com", "*.x.com"))
    }

    @Test
    fun `short names are cut at a word boundary`() {
        assertEquals("My Project", SiteManifest.shortenAtWord("My Project Dashboard", 18))
        assertEquals("Short", SiteManifest.shortenAtWord("Short", 18))
    }

    @Test
    fun `a minimal manifest takes the documented defaults`() {
        val manifest = SiteManifest.fromJson(JSONObject("""{"start_url":"https://example.com"}"""))
        assertEquals("example.com", manifest.name)
        assertEquals("none", manifest.offline)
        assertEquals("uncategorised", manifest.category)
        assertTrue(manifest.permissions.isEmpty())
        assertFalse(manifest.restrictNetwork)
    }

    @Test
    fun `permissions the runtime does not know are dropped rather than trusted`() {
        val manifest = SiteManifest.fromJson(
            JSONObject("""{"start_url":"https://example.com","permissions":["camera","lasers","idle-detection"]}"""),
        )
        assertEquals(listOf("camera"), manifest.permissions)
        assertFalse(manifest.grants("idle-detection"))
    }

    @Test
    fun `a phone always presents frameless and fullscreen`() {
        val manifest = SiteManifest.fromJson(
            JSONObject("""{"start_url":"https://example.com","window":{"chrome":"full"}}"""),
        )
        // window.chrome is a desktop concern; a phone has no frame to keep.
        assertTrue(manifest.isFullscreenFrameless())
    }

    @Test
    fun `network restriction reads its allow list`() {
        val manifest = SiteManifest.fromJson(
            JSONObject(
                """{"start_url":"https://example.com","network":{"restrict":true,"allow":["*.cdn.example.com"]}}""",
            ),
        )
        assertTrue(manifest.restrictNetwork)
        assertEquals(listOf("*.cdn.example.com"), manifest.allowHosts)
    }
}
