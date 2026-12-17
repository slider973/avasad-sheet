import UIKit
import Flutter
import flutter_local_notifications
import native_geofence

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    // Cette ligne n'est plus nécessaire dans les versions récentes du plugin
    // FlutterLocalNotificationsPlugin.setPluginRegistrantCallback { (registry) in
    //     GeneratedPluginRegistrant.register(with: registry)
    // }

    // ⚠️ ORDRE CRITIQUE : ce callback doit être posé AVANT
    // GeneratedPluginRegistrant.register ci-dessous. Le `register` de
    // native_geofence appelle `fatalError` si le callback est encore nil —
    // l'application plante alors au lancement, avant tout affichage.
    // L'isolate d'arrière-plan déclenché par un événement de zone s'en sert
    // pour enregistrer les plugins dont il a besoin.
    NativeGeofencePlugin.setPluginRegistrantCallback { registry in
      GeneratedPluginRegistrant.register(with: registry)
    }

    // Les plugins sont enregistrés dans didInitializeImplicitFlutterEngine
    // (cycle de vie UIScene, voir plus bas).

    if #available(iOS 10.0, *) {
      UNUserNotificationCenter.current().delegate = self as? UNUserNotificationCenterDelegate
    }

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  // Cycle de vie UIScene, obligatoire depuis iOS 27 : sans lui, l'app plante
  // au lancement (_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption).
  // Le moteur Flutter est créé par la scène, d'où l'enregistrement ici.
  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
  }
}
                                                                                                                                                                                                                                          
