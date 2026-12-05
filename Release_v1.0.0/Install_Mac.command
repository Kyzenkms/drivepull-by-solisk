#!/bin/bash
clear
echo "=============================================="
echo " Installing DrivePull Pro for After Effects   "
echo "=============================================="

CEP_DIR="$HOME/Library/Application Support/Adobe/CEP/extensions"
mkdir -p "$CEP_DIR"

SRC_DIR="$(dirname "$0")/DrivePullPro"

if [ ! -d "$SRC_DIR" ]; then
    echo "Error: Could not find DrivePullPro folder next to this script."
    exit 1
fi

cp -R "$SRC_DIR" "$CEP_DIR/"

echo "Enabling Adobe PlayerDebugMode..."
defaults write com.adobe.CSXS.9 PlayerDebugMode 1
defaults write com.adobe.CSXS.10 PlayerDebugMode 1
defaults write com.adobe.CSXS.11 PlayerDebugMode 1
defaults write com.adobe.CSXS.12 PlayerDebugMode 1
defaults write com.adobe.CSXS.13 PlayerDebugMode 1
defaults write com.adobe.CSXS.14 PlayerDebugMode 1
defaults write com.adobe.CSXS.15 PlayerDebugMode 1
defaults write com.adobe.CSXS.16 PlayerDebugMode 1
defaults write com.adobe.CSXS.17 PlayerDebugMode 1

killall cfprefsd 2>/dev/null

echo ""
echo "Install Complete! Restart After Effects to load DrivePull Pro."
echo "You can close this terminal window now."
