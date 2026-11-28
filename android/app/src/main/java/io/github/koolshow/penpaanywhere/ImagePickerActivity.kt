package io.github.koolshow.penpaanywhere

import android.net.Uri
import android.os.Bundle
import android.util.Base64
import android.util.Log
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity

class ImagePickerActivity : AppCompatActivity() {

    companion object {
        @Volatile
        var onImagePicked: ((String) -> Unit)? = null
    }

    private var delivered = false

    private val picker = registerForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if (uri != null) {
            try {
                val mime = contentResolver.getType(uri) ?: "image/png"
                val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
                if (bytes != null && bytes.isNotEmpty()) {
                    val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                    delivered = true
                    val cb = onImagePicked
                    onImagePicked = null
                    cb?.invoke("data:$mime;base64,$b64")
                } else {
                    Toast.makeText(this, getString(R.string.toast_image_load_failed), Toast.LENGTH_SHORT).show()
                }
            } catch (e: Exception) {
                Log.w("PenpaAnywhereWeb", "ImagePickerActivity failed to read selected URI", e)
                Toast.makeText(this, getString(R.string.toast_image_load_failed), Toast.LENGTH_SHORT).show()
            }
        }
        finish()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        picker.launch("image/*")
    }

    override fun onDestroy() {
        if (isFinishing && !delivered) {
            onImagePicked = null
        }
        super.onDestroy()
    }
}
