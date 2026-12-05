/**
 * DrivePull Pro host script
 */

function dpImportFile(path) {
    try {
        var f = new File(path);
        if (!f.exists) return "error:file-missing";
        app.beginUndoGroup("DrivePull Pro Import");
        var imported = app.project.importFile(new ImportOptions(f));
        if (imported) imported.label = 11;
        app.endUndoGroup();
        return "ok:" + (imported ? imported.name : "unknown");
    } catch (e) {
        return "error:" + e.toString();
    }
}

function dpApplyPreset(path) {
    try {
        var f = new File(path);
        if (!f.exists) return "error:file-missing";
        app.beginUndoGroup("Apply DrivePull Preset");
        var activeItem = app.project.activeItem;
        if (!activeItem || !(activeItem instanceof CompItem)) return "error:no-active-comp";
        var selectedLayers = activeItem.selectedLayers;
        if (selectedLayers.length === 0) return "error:no-layer-selected";
        for (var i = 0; i < selectedLayers.length; i++) {
            selectedLayers[i].applyPreset(f);
        }
        app.endUndoGroup();
        return "ok:applied";
    } catch (e) {
        return "error:" + e.toString();
    }
}

function dpSavePreset(path) {
    try {
        var f = new File(path);
        if (!f.exists) return "error:file-missing";

        var adobeFolder = new Folder(Folder.myDocuments.fsName + "/Adobe");
        if (!adobeFolder.exists) return "error:adobe-folder-not-found";

        // Version-based detection
        var majorVer = app.version.split('.')[0];
        var possibleNames = [
            "After Effects " + majorVer + ".0",
            "After Effects " + (parseInt(majorVer) + 1980), // e.g. 23 -> 2023
            "After Effects CC " + (parseInt(majorVer) + 1980)
        ];

        var aeDocFolder = null;
        for (var i = 0; i < possibleNames.length; i++) {
            var testFolder = new Folder(adobeFolder.fsName + "/" + possibleNames[i]);
            if (testFolder.exists) {
                aeDocFolder = testFolder;
                break;
            }
        }

        // If still nothing, try to find any AE folder
        if (!aeDocFolder) {
            var files = adobeFolder.getFiles("After Effects*");
            if (files.length > 0) aeDocFolder = files[files.length - 1]; // Take latest
        }

        if (!aeDocFolder) return "error:ae-documents-folder-not-found";

        // Ensure path to User Presets/DrivePull
        var upPath = aeDocFolder.fsName + "/User Presets";
        var upFolder = new Folder(upPath);
        if (!upFolder.exists) upFolder.create();

        var dpPath = upPath + "/DrivePull";
        var dpFolder = new Folder(dpPath);
        if (!dpFolder.exists) {
            var success = dpFolder.create();
            if (!success) return "error:cannot-create-folder (" + dpPath + ")";
        }

        var dest = new File(dpFolder.fsName + "/" + f.name);
        if (f.copy(dest)) {
            return "ok:saved";
        } else {
            return "error:copy-failed-check-perms";
        }
    } catch (e) {
        return "error:" + e.toString();
    }
}
