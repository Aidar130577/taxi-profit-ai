"""Experimental local PP-OCRv5 line recognition. Input must be an already cropped line."""
import argparse
from pathlib import Path
import time

import numpy as np
import onnxruntime
from PIL import Image, ImageDraw, ImageFont
import yaml


def recognize(session, labels, image):
    rgb = image.convert("RGB")
    width = max(1, round(rgb.width * 48 / rgb.height))
    if width > 3200:
        raise ValueError("Crop a single text line with a smaller aspect ratio")
    resized = rgb.resize((width, 48), Image.Resampling.BILINEAR)
    bgr = np.asarray(resized, dtype=np.float32)[:, :, ::-1]
    tensor = np.zeros((1, 3, 48, max(320, width)), dtype=np.float32)
    tensor[0, :, :, :width] = (bgr.transpose(2, 0, 1) / 255.0 - 0.5) / 0.5
    (rows,) = session.run(None, {session.get_inputs()[0].name: tensor})
    if rows.ndim != 3 or rows.shape[-1] != len(labels):
        raise ValueError("The ONNX output does not match the model dictionary")
    previous = None
    decoded = []
    for index in rows[0].argmax(axis=1):
        if index != 0 and index != previous:
            decoded.append(labels[index])
        previous = index
    return "".join(decoded)


def synthetic_line(text, font):
    left, top, right, bottom = font.getbbox(text)
    image = Image.new("RGB", (right - left + 20, bottom - top + 16), "white")
    ImageDraw.Draw(image).text((10 - left, 8 - top), text, fill="black", font=font)
    return image


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("config", type=Path, help="inference.yml from the same model archive")
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--image", type=Path)
    inputs.add_argument("--synthetic-font", type=Path)
    args = parser.parse_args()
    config = yaml.safe_load(args.config.read_text(encoding="utf-8"))["PostProcess"]
    if config["name"] != "CTCLabelDecode":
        raise ValueError("The model does not use the expected CTC decoder")
    labels = [""] + config["character_dict"] + [" "]
    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = 2
    session = onnxruntime.InferenceSession(
        str(args.model), sess_options=options, providers=["CPUExecutionProvider"]
    )
    if args.image:
        with Image.open(args.image) as image:
            print(recognize(session, labels, image))
        return

    font = ImageFont.truetype(str(args.synthetic_font), size=38)
    cases = ["Алматы", "Қонаев көшесі", "Әуежай", "Терминал T2"]
    for expected in cases:
        image = synthetic_line(expected, font)
        started = time.perf_counter()
        actual = recognize(session, labels, image)
        print(f"{expected!r} -> {actual!r} in {(time.perf_counter()-started)*1000:.1f} ms")
        if actual != expected:
            raise SystemExit("Synthetic OCR check failed")


if __name__ == "__main__":
    main()
