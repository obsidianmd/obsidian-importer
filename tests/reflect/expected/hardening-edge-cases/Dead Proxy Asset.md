Images whose proxy serves an HTML error page with HTTP 200 (should fail cleanly, not save HTML as an image). With a fileName:

![](https://httpbin.org/html)

And without one (pre-fix this was saved as a .png and embedded):

![](https://httpbin.org/html)