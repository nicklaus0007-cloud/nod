package org.nod.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class XShareTest {
    @Test fun normalizesSharedPosts() {
        val expected = "https://x.com/i/status/123"
        for (text in listOf(
            "https://x.com/a/status/123?s=20&t=abc",
            "Voir (https://twitter.com/a/status/123).",
            "https://mobile.twitter.com/i/web/status/123",
            "https://x.com/i/status/123",
            "https://twitter.com/statuses/123",
            "https://example.com/ puis https://X.com/a/status/123",
        )) assertEquals(expected, Links.publicXPost(text))
        assertEquals("$expected/video/2", Links.publicXPost("https://x.com/a/status/123/video/2?s=46"))
    }

    @Test fun firstVideoUsesPostEvenWhenRetryingAnOldLink() {
        val post = "https://x.com/demo/status/2137258164760506810"
        val expected = "https://x.com/i/status/2137258164760506810"
        assertEquals(expected, Links.publicXPost("Voir $post/video/1?s=46"))
        assertEquals(expected, Links.engineUrl("$post/video/1"))
        assertEquals(expected, Links.engineUrl("$post/video/1/?t=abc"))
        assertEquals("$expected/video/2", Links.engineUrl("$post/video/2"))
    }

    @Test fun ignoresUnrelatedLinks() {
        for (text in listOf(null, "", "https://notx.com/a/status/123", "https://x.com/a",
            "https://x.com.evil.org/a/status/123", "https://example.com/?q=https://x.com/a/status/123",
            "https://x.com/a/status/abc", "https://x.com/a/status/123/photo/1"
        )) assertNull(Links.publicXPost(text))
    }
}
