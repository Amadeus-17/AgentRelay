package local.deskduo.app

import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class VoiceRecorderTest {
    @Test fun headerAndPcmAreLittleEndian() {
        val data = VoicePcm.wav(shortArrayOf(1, -32768, 32767, 4), 3)
        val buf = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(50, data.size)
        assertEquals("RIFF", String(data, 0, 4))
        assertEquals(42, buf.getInt(4))
        assertEquals("WAVEfmt ", String(data, 8, 8))
        assertEquals(16, buf.getInt(16))
        assertEquals(1, buf.getShort(20).toInt())
        assertEquals(1, buf.getShort(22).toInt())
        assertEquals(16000, buf.getInt(24))
        assertEquals(32000, buf.getInt(28))
        assertEquals(2, buf.getShort(32).toInt())
        assertEquals(16, buf.getShort(34).toInt())
        assertEquals("data", String(data, 36, 4))
        assertEquals(6, buf.getInt(40))
        assertEquals(-32768, buf.getShort(46).toInt())
        assertEquals(32767, buf.getShort(48).toInt())
    }

    @Test fun normalizedRmsAndInterval() {
        assertEquals(0.0, VoicePcm.level(ShortArray(4), 0, 4), 0.0)
        assertEquals(0.5, VoicePcm.level(shortArrayOf(1, -16384, 16384), 1, 2), 0.0001)
        assertEquals(1.0, VoicePcm.level(shortArrayOf(-32768), 0, 1), 0.0)
        assertEquals(1280, VoicePcm.BLOCK)
    }

    @Test fun allowsRecordingsLongerThanSixtySeconds() {
        val samples = 16000 * 90
        val wav = VoicePcm.wav(ShortArray(samples), samples)
        assertEquals(44 + samples * 2, wav.size)
        assertEquals(samples * 2, ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN).getInt(40))
    }
}
