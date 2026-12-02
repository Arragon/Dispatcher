import AppKit

let application = NSApplication.shared
application.setActivationPolicy(.regular)
DispatchQueue.main.async {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.message = "选择需要登记的 Git 仓库目录"
    panel.prompt = "选择"
    panel.directoryURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)

    if #available(macOS 14, *) {
        application.activate()
    } else {
        application.activate(ignoringOtherApps: true)
    }
    panel.makeKeyAndOrderFront(nil)

    let result: [String: String]
    if panel.runModal() == .OK, let url = panel.url {
        result = ["state": "selected", "path": url.path]
    } else {
        result = ["state": "cancelled"]
    }
    guard let response = try? JSONSerialization.data(withJSONObject: result) else { exit(1) }
    FileHandle.standardOutput.write(response)
    exit(0)
}
application.run()
