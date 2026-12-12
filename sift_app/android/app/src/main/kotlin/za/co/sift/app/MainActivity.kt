package za.co.sift.app

import android.app.Activity
import android.content.Intent
import android.content.IntentSender
import com.google.android.gms.auth.api.identity.GetPhoneNumberHintIntentRequest
import com.google.android.gms.auth.api.identity.Identity
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

// FlutterFragmentActivity (not FlutterActivity) is required by local_auth so
// the biometric prompt can attach to the host fragment activity.
class MainActivity : FlutterFragmentActivity() {
    private val phoneHintRequestCode = 4521
    // SPIKE: holds the Flutter callback across the activity-result round trip
    // for the Phone Number Hint test. Not used by the real auth flow.
    private var pendingPhoneHintResult: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        // Lets the floating "online" bubble bring the app back to the front when
        // tapped. Apps holding SYSTEM_ALERT_WINDOW are exempt from Android's
        // background-activity-start restriction, so this works from the overlay.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "sift/app")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "bringToFront" -> {
                        val intent = Intent(this, MainActivity::class.java).apply {
                            addFlags(
                                Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                                    Intent.FLAG_ACTIVITY_NEW_TASK
                            )
                        }
                        startActivity(intent)
                        result.success(true)
                    }
                    "getPhoneHint" -> {
                        pendingPhoneHintResult = result
                        val request = GetPhoneNumberHintIntentRequest.builder().build()
                        Identity.getSignInClient(this)
                            .getPhoneNumberHintIntent(request)
                            .addOnSuccessListener { pendingIntent ->
                                try {
                                    startIntentSenderForResult(
                                        pendingIntent.intentSender,
                                        phoneHintRequestCode,
                                        null, 0, 0, 0,
                                    )
                                } catch (e: IntentSender.SendIntentException) {
                                    pendingPhoneHintResult?.error(
                                        "LAUNCH_FAILED", e.message, null
                                    )
                                    pendingPhoneHintResult = null
                                }
                            }
                            .addOnFailureListener { e ->
                                pendingPhoneHintResult?.error(
                                    "NO_HINT_AVAILABLE", e.message, null
                                )
                                pendingPhoneHintResult = null
                            }
                    }
                    else -> result.notImplemented()
                }
            }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == phoneHintRequestCode) {
            if (resultCode == Activity.RESULT_OK && data != null) {
                try {
                    val number = Identity.getSignInClient(this).getPhoneNumberFromIntent(data)
                    pendingPhoneHintResult?.success(number)
                } catch (e: Exception) {
                    pendingPhoneHintResult?.error("PARSE_FAILED", e.message, null)
                }
            } else {
                pendingPhoneHintResult?.error("CANCELLED", "User dismissed the picker", null)
            }
            pendingPhoneHintResult = null
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }
}
