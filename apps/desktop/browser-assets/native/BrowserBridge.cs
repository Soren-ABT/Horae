using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading.Tasks;

internal static class BrowserBridge {
    private static int Main(string[] args) {
        try {
            var config = File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "connection.txt"));
            if (config.Length != 3 || args.Length < 1 || args[0].TrimEnd('/') != config[2]) return 2;
            using (var pipe = new NamedPipeClientStream(".", config[0], PipeDirection.InOut, PipeOptions.Asynchronous)) {
                pipe.Connect(4000);
                var hello = Encoding.UTF8.GetBytes("{\"auth\":\"" + config[1] + "\"}");
                var size = BitConverter.GetBytes(hello.Length);
                pipe.Write(size, 0, size.Length);
                pipe.Write(hello, 0, hello.Length);
                pipe.Flush();
                var input = Console.OpenStandardInput();
                var output = Console.OpenStandardOutput();
                Task.WaitAny(input.CopyToAsync(pipe), pipe.CopyToAsync(output));
            }
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }
}
