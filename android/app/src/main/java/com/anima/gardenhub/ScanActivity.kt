package com.anima.gardenhub

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.widget.Button
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

/**
 * Reads the hub's pairing QR code with the camera (#354).
 *
 * Camera frames are decoded on this device by zxing's QR reader. Nothing is
 * sent anywhere. The camera permission is asked here, when the owner pressed
 * "Scan QR code", never at app start. The result is only the text of a code
 * that [ScanRules] accepts; the page then handles it like pasted text.
 */
class ScanActivity : AppCompatActivity() {
    private lateinit var texture: TextureView
    private lateinit var hint: TextView
    private val cameraThread = HandlerThread("ghub-scan").also { it.start() }
    private val cameraHandler = Handler(cameraThread.looper)
    private var camera: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var reader: ImageReader? = null
    private var opened = false

    @Volatile
    private var finished = false

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startCamera() else finishWith(REASON_DENIED)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        texture = TextureView(this)
        hint = TextView(this).apply {
            text = "Point the camera at the QR code on the hub"
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#99000000"))
            setPadding(24, 24, 24, 24)
            gravity = Gravity.CENTER
        }
        val cancel = Button(this).apply {
            text = "Cancel"
            setOnClickListener { finishWith(REASON_CANCELLED) }
        }
        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(texture, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            addView(hint, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP))
            addView(cancel, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = 64 })
        }
        setContentView(root)
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startCamera()
        } else {
            permission.launch(Manifest.permission.CAMERA)
        }
    }

    private fun startCamera() {
        if (texture.isAvailable) {
            openCamera()
        } else {
            texture.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) = openCamera()
                override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {}
                override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean = true
                override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun openCamera() {
        if (opened || finished) return
        opened = true
        val manager = getSystemService(CAMERA_SERVICE) as CameraManager
        val id = manager.cameraIdList.firstOrNull {
            manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
        } ?: manager.cameraIdList.firstOrNull()
        if (id == null) {
            finishWith(REASON_UNAVAILABLE)
            return
        }
        val sizes = manager.getCameraCharacteristics(id)
            .get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            ?.getOutputSizes(ImageFormat.YUV_420_888)
        val size = sizes?.filter { it.width <= 1280 && it.height <= 960 }?.maxByOrNull { it.width * it.height }
        if (size == null) {
            finishWith(REASON_UNAVAILABLE)
            return
        }
        val imageReader = ImageReader.newInstance(size.width, size.height, ImageFormat.YUV_420_888, 2)
        imageReader.setOnImageAvailableListener({ source -> decode(source) }, cameraHandler)
        reader = imageReader
        texture.surfaceTexture?.setDefaultBufferSize(size.width, size.height)
        val previewSurface = Surface(texture.surfaceTexture)
        try {
            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    camera = device
                    if (finished) { device.close(); return }
                    device.createCaptureSession(
                        listOf(previewSurface, imageReader.surface),
                        object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(configured: CameraCaptureSession) {
                                if (finished) return
                                session = configured
                                val request = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                                    addTarget(previewSurface)
                                    addTarget(imageReader.surface)
                                    set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                                }
                                configured.setRepeatingRequest(request.build(), null, cameraHandler)
                            }

                            override fun onConfigureFailed(failed: CameraCaptureSession) = finishWith(REASON_UNAVAILABLE)
                        },
                        cameraHandler,
                    )
                }

                override fun onDisconnected(device: CameraDevice) { device.close(); finishWith(REASON_UNAVAILABLE) }
                override fun onError(device: CameraDevice, error: Int) { device.close(); finishWith(REASON_UNAVAILABLE) }
            }, cameraHandler)
        } catch (error: Exception) {
            finishWith(REASON_UNAVAILABLE)
        }
    }

    private fun decode(source: ImageReader) {
        val image = source.acquireLatestImage() ?: return
        try {
            if (finished) return
            val plane = image.planes[0]
            val buffer = plane.buffer
            val data = ByteArray(buffer.remaining())
            buffer.get(data)
            val luminance = PlanarYUVLuminanceSource(data, plane.rowStride, image.height, 0, 0, image.width, image.height, false)
            val text = try {
                QRCodeReader().decode(
                    BinaryBitmap(HybridBinarizer(luminance)),
                    mapOf(
                        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                        DecodeHintType.TRY_HARDER to true,
                    ),
                ).text
            } catch (notFound: com.google.zxing.ReaderException) {
                null
            } ?: return
            val accepted = ScanRules.accept(text)
            if (accepted == null) {
                runOnUiThread { hint.text = "That QR code is not a Garden Hub pairing code" }
            } else {
                finishWith(null, accepted)
            }
        } finally {
            image.close()
        }
    }

    private fun finishWith(reason: String?, text: String? = null) {
        if (finished) return
        finished = true
        runOnUiThread {
            setResult(RESULT_OK, Intent().putExtra(EXTRA_TEXT, text).putExtra(EXTRA_REASON, reason))
            finish()
        }
    }

    override fun onDestroy() {
        finished = true
        runCatching { session?.close() }
        runCatching { camera?.close() }
        runCatching { reader?.close() }
        cameraThread.quitSafely()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_TEXT = "text"
        const val EXTRA_REASON = "reason"
        const val REASON_DENIED = "denied"
        const val REASON_CANCELLED = "cancelled"
        const val REASON_UNAVAILABLE = "unavailable"
    }
}
