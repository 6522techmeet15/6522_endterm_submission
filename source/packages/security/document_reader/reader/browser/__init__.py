"""Opening a typed page that needs JavaScript in the installed browser and printing it to a PDF (#305).

``find``: which browser. ``guard_proxy``: the proxy every connection of that browser goes through.
``print_job``: the worker process that runs both and returns the PDF. ``client``: the host side, which
starts the job and checks what it returns. The PDF then goes through the PDF pipeline like an upload.
"""
