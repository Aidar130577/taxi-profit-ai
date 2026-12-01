# Проверка кириллического распознавания на CPU

Проверен [cyrillic_PP-OCRv5_mobile_rec](https://huggingface.co/PaddlePaddle/cyrillic_PP-OCRv5_mobile_rec). Карточка модели указывает Apache-2.0. [Архив модели PaddleOCR](https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/cyrillic_PP-OCRv5_mobile_rec_infer.tar) имел SHA-256 `ef0c66f19ebe6849daf9aa7485e9253d2a8d851e165e208bf08ba68a620ae645`. В словаре из самого архива 850 символов, включая все проверенные казахские буквы `ӘҒҚҢӨҰҮҺІәғқңөұүһі`. В старом словаре Cyrillic часть этих букв отсутствует. Официальная модель поставляется в формате Paddle.

Для воспроизведения распаковать архив и установить в отдельное Python 3.12 окружение `paddlepaddle==3.2.2`, `paddle2onnx==2.1.0`, `setuptools==80.10.2`, `onnxruntime==1.23.2`, `Pillow==12.1.0` и `PyYAML==6.0.3`.

```sh
paddle2onnx --model_dir cyrillic_PP-OCRv5_mobile_rec_infer \
  --model_filename inference.json --params_filename inference.pdiparams \
  --save_file cyrillic-v5.onnx --opset_version 17
python experiments/ocr/recognize_line.py cyrillic-v5.onnx \
  cyrillic_PP-OCRv5_mobile_rec_infer/inference.yml \
  --synthetic-font /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf
```

Локально CPU распознал 4 из 4 синтетических строк за 19–28 мс на строку, без загрузки модели в замер. Параметр `--image` принимает уже вырезанную строку. Это проверка распознавания строки, а обнаружение строк на снимке, Android 10, MediaProjection и качество на карточках Яндекс Про пока требуют отдельных испытаний. Модель и конвертированные веса в APK и Git не включены.
