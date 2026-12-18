package local.deskduo.app

internal const val MAX_PHONE_INBOUND_FRAME = 4 * 1024 * 1024
internal fun phoneFrameWithinLimit(text: String): Boolean =
    text.length <= MAX_PHONE_INBOUND_FRAME && text.toByteArray(Charsets.UTF_8).size <= MAX_PHONE_INBOUND_FRAME
