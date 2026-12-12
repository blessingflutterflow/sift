import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Talks to the Cloud Functions that email a 6-digit code (via Resend), then
/// establishes a Firebase session from the returned custom token.
///
/// Replaces [OtpService]'s Twilio/phone flow as the login channel — phone
/// is now collected during profile setup but not OTP-verified.
///
/// Region must match the deployed functions (europe-west1).
class EmailOtpService {
  EmailOtpService({FirebaseFunctions? functions, FirebaseAuth? auth})
      : _functions =
            functions ?? FirebaseFunctions.instanceFor(region: 'europe-west1'),
        _auth = auth ?? FirebaseAuth.instance;

  final FirebaseFunctions _functions;
  final FirebaseAuth _auth;

  /// Triggers an emailed code to [email].
  Future<void> sendOtp(String email) async {
    await _functions.httpsCallable('sendEmailOtp').call(<String, dynamic>{
      'email': email,
    });
  }

  /// Verifies [code]; on success signs the user into Firebase and returns uid.
  /// Throws [FirebaseFunctionsException] (e.g. code 'unauthenticated') on a bad
  /// or expired code.
  Future<String> verifyOtp(String email, String code) async {
    final result = await _functions.httpsCallable('verifyEmailOtp').call(
      <String, dynamic>{'email': email, 'code': code},
    );
    final token = (result.data as Map)['token'] as String;
    final cred = await _auth.signInWithCustomToken(token);
    return cred.user!.uid;
  }

  String? get currentUid => _auth.currentUser?.uid;

  Future<void> signOut() => _auth.signOut();
}

final emailOtpServiceProvider = Provider<EmailOtpService>((ref) => EmailOtpService());
