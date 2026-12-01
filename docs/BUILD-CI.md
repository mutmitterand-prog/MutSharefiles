# Compiler les versions Android et Windows de TRANSFERT

## APK Android

1. Ouvrez GitHub > Actions.
2. Choisissez **Compiler APK Android TRANSFERT**.
3. Cliquez sur **Run workflow** sur la branche `main`.
4. Après réussite, téléchargez l'artefact `TRANSFERT-Android-1.0.xx-APK`.
5. Décompressez-le pour récupérer `app-release.apk`.

Pour que les futures mises à jour restent compatibles même après plusieurs mois sans compilation, vous pouvez configurer les secrets GitHub `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD` (et en option `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`). Sinon, le workflow conserve automatiquement sa clé entre deux compilations récentes via le cache GitHub.

## Installateur Windows EXE

1. Ouvrez GitHub > Actions.
2. Choisissez **Compiler EXE Windows TRANSFERT**.
3. Cliquez sur **Run workflow** sur la branche `main`.
4. Après réussite, téléchargez l'artefact `TRANSFERT-Windows-1.0.12-EXE`.
5. Décompressez-le pour récupérer `TRANSFERT-Setup-1.0.12.exe`.

Les deux compilations sont indépendantes : l'APK est construit sur Ubuntu et l'EXE sur Windows. Il faut lancer chaque workflow séparément si vous souhaitez les deux fichiers.

## Limites de validation

La réussite d'une compilation confirme la génération du paquet, mais ne remplace pas les essais sur un téléphone avec une clé FAT32 ou un disque NTFS, ni les essais d'installation et d'utilisation sur Windows.
