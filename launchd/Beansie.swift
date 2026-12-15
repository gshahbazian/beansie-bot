import Darwin
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("Beansie: \(message)\n".utf8))
    exit(EXIT_FAILURE)
}

guard CommandLine.arguments.count == 1,
      let node = Bundle.main.object(forInfoDictionaryKey: "BeansieNode") as? String,
      let root = Bundle.main.object(forInfoDictionaryKey: "BeansieRoot") as? String,
      node.hasPrefix("/"), root.hasPrefix("/") else {
    fail("Run the installed Beansie app through its LaunchAgent.")
}

guard chdir(root) == 0 else {
    fail("Cannot enter \(root): \(String(cString: strerror(errno)))")
}

unsetenv("NODE_OPTIONS")
unsetenv("NODE_PATH")

var child: pid_t = 0
var defaults = sigset_t()
let signals = [SIGTERM, SIGINT].map { number in
    sigaddset(&defaults, number)
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { kill(child, number) }
    source.resume()
    return source
}

// Keep Node in launchd's process group so a launcher crash cannot orphan the server.
var attributes: posix_spawnattr_t?
guard posix_spawnattr_init(&attributes) == 0,
      posix_spawnattr_setsigdefault(&attributes, &defaults) == 0,
      posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSIGDEF)) == 0 else {
    fail("Cannot initialize process attributes.")
}

let args = [node, "--import", "tsx", "\(root)/packages/server/src/index.ts"]
var argv = args.map { strdup($0) }
guard !argv.contains(where: { $0 == nil }) else { fail("Cannot allocate arguments.") }
argv.append(nil)
let result = posix_spawn(&child, node, nil, &attributes, &argv, environ)
posix_spawnattr_destroy(&attributes)
argv.forEach { free($0) }
guard result == 0 else {
    fail("Cannot start \(node): \(String(cString: strerror(result)))")
}

DispatchQueue.global().async {
    var status: Int32 = 0
    while waitpid(child, &status, 0) == -1 {
        if errno != EINTR { fail("Cannot wait for the server.") }
    }
    let signal = status & 0x7f
    exit(signal == 0 ? (status >> 8) & 0xff : 128 + signal)
}
dispatchMain()
