# Bundled models

`ppocr-det-v3.onnx`: PaddleOCR PP-OCRv3 text detection model (`ch_PP-OCRv3_det_infer`), ONNX conversion as shipped by
RapidOCR (`rapidocr_onnxruntime` 1.2.3). Licensed under the Apache License 2.0:
https://github.com/PaddlePaddle/PaddleOCR/blob/main/LICENSE

The DINOv2-small image model is not bundled; it is downloaded at runtime from
https://huggingface.co/Xenova/dinov2-small (Apache-2.0). Set `VITE_DINO_URL` to serve it from elsewhere.
