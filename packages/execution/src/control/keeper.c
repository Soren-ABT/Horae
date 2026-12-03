#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* PID 1 belongs to UID 1001. User programs run under a separate UID. */
int main(int argc, char **argv) {
  if (argc != 2 || getuid() != 1001 || getpid() != 1) return 126;
  char *end = NULL;
  long milliseconds = strtol(argv[1], &end, 10);
  if (!end || *end || milliseconds < 1000 || milliseconds > 330000) return 126;
  struct timespec start, now, pause = {0, 25000000};
  if (clock_gettime(CLOCK_MONOTONIC, &start)) return 126;
  for (;;) {
    while (waitpid(-1, NULL, WNOHANG) > 0) {}
    if (clock_gettime(CLOCK_MONOTONIC, &now)) return 126;
    if ((now.tv_sec-start.tv_sec)*1000 + (now.tv_nsec-start.tv_nsec)/1000000 >= milliseconds) _exit(124);
    nanosleep(&pause, NULL);
  }
}
